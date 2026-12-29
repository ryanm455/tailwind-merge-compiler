#!/usr/bin/env bun
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { Project } from "ts-morph"
import { analyzeFile, analyzeProject } from "./analyzer/analyze"
import { discoverWorkspaceContext, type WorkspaceDiscovery } from "./analyzer/fastScan"
import { findCnModule } from "./analyzer/imports"
import type { FileReport } from "./analyzer/ir"
import { computeReachableFiles, DEFAULT_ENTRY_GLOBS, findEntryFiles, isTestFile } from "./analyzer/reachability"
import { defaultCacheDir } from "./config/cache"
import { loadCn } from "./config/loadCn"
import { analyzeDivergences, DEFAULT_ROUTE_GLOBS, type DivergenceAnalysis } from "./divergence"
import { transformSourceFile } from "./index"
import { fullyFoldableFiles, renderReport, summarize } from "./report"
import { buildFamilies, buildResolver, transformCnModule, validateResolver } from "./resolver/generate"
import { declaredNames, planFile, type CompilePlan } from "./transform/plan"
import { resolveTsConfig, safeRealpath, samePath } from "./utils/paths"

type CliOptions = {
  root: string
  out?: string
  cnModule?: string
  exportName: string
  list: boolean
  verbose: boolean
  spans: string[]
  maxDepth?: number
  maxContexts?: number
  routes: boolean
  routeGlobs: string[]
  entries: string[]
  pruneSingletons: boolean
  cache: boolean
}

type CliContext = {
  project: Project
  discovered: WorkspaceDiscovery | null
  tsConfigFilePath?: string
  effectiveSpans: string[]
  cnModule: string | null
  totalFiles: number
  entryFiles: string[]
  reachableFiles: Set<string>
  excludedFilesWithCn: { file: string; count: number }[]
}

const COMPACT_CAP = 5
const DIVERGENCE_CAP = 20

const usage = () =>
  [
    "Usage: tailwind-merge-compiler <analyze|build> [options]",
    "       (aliases: tw-optimize, tw-optimise)",
    "",
    "Commands:",
    "  analyze  Whole-program report of foldable vs. runtime-kept cn() calls,",
    "           class conflicts, component resolvability, and optional route maps.",
    "  build    Compile foldable calls, rewrite the cn module with a validated",
    "           trimmed resolver, and emit transformed source to --out.",
    "",
    "Options:",
    "  --root <dir>        app directory containing tsconfig.json (default: .)",
    "  --cn-module <file>  path to the module exporting the merge fn (default: auto-discovered)",
    "  --export-name <n>   export to load from the cn module (default: cn)",
    "  --span <path>       extra workspace source dir to include (repeatable; auto-discovered by default)",
    "  --entry <glob>      entry point glob for reachability analysis (repeatable)",
    "  --max-depth <n>     analyze: component nesting depth cap (default: 24)",
    "  --max-contexts <n>  analyze: per-component context environments cap (default: 200)",
    "  --routes            analyze: print per-route class maps",
    "  --route-glob <g>    add a route glob (repeatable; implies --routes)",
    "  --out <path>        build: output dir (default: dist/optimised); analyze: JSON report file",
    "  --prune-singletons     build: drop isolated singleton groups (default: on)",
    "  --no-prune-singletons  build: keep isolated singleton groups in the resolver",
    "  --no-cache          build: bypass the disk cache for learned group claims",
    "  --list              analyze: also print fully foldable files",
    "  --verbose           analyze: print per-site warnings, advice, and full divergence details",
    "",
  ].join("\n")

function parseArgs(argv: string[]): { command: string; options: CliOptions } {
  const options: CliOptions = {
    root: ".", exportName: "cn", list: false, verbose: false,
    spans: [], routes: false, routeGlobs: [], entries: [], pruneSingletons: true, cache: true,
  }
  let command = ""
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case "--root": options.root = argv[++i]; break
      case "--cn-module": options.cnModule = argv[++i]; break
      case "--export-name": options.exportName = argv[++i]; break
      case "--out": options.out = argv[++i]; break
      case "--span": options.spans.push(argv[++i]); break
      case "--entry": options.entries.push(argv[++i]); break
      case "--max-depth": options.maxDepth = Number(argv[++i]); break
      case "--max-contexts": options.maxContexts = Number(argv[++i]); break
      case "--routes": options.routes = true; break
      case "--route-glob": options.routes = true; options.routeGlobs.push(argv[++i]); break
      case "--prune-singletons": options.pruneSingletons = true; break
      case "--no-prune-singletons": options.pruneSingletons = false; break
      case "--no-cache": options.cache = false; break
      case "--list": options.list = true; break
      case "--verbose": options.verbose = true; break
      case "--help":
      case "-h": return { command: "", options }
      default: if (!command && !arg.startsWith("-")) command = arg
    }
  }
  return { command, options }
}

const routeGlobsFor = (o: CliOptions) => (o.routeGlobs.length > 0 ? o.routeGlobs : DEFAULT_ROUTE_GLOBS)
const entryGlobsFor = (o: CliOptions) =>
  o.entries.length > 0 ? o.entries : o.routeGlobs.length > 0 ? [...DEFAULT_ENTRY_GLOBS, ...o.routeGlobs] : DEFAULT_ENTRY_GLOBS
const relative = (root: string, file: string) => {
  const rel = path.relative(root, file)
  return rel.startsWith("..") ? file : rel
}

function withSilentConsole<T>(fn: () => Promise<T>): Promise<T> {
  const saved = { warn: console.warn, error: console.error, log: console.log }
  console.warn = console.error = console.log = () => {}
  return fn().finally(() => Object.assign(console, saved))
}

function loadContext(root: string, options: CliOptions): CliContext {
  const explicitCn = options.cnModule ? path.resolve(process.cwd(), options.cnModule) : undefined
  const discovered = !options.cnModule || options.spans.length === 0
    ? discoverWorkspaceContext(root, {
        cnModule: explicitCn,
        exportName: options.exportName,
        entryGlobs: options.entries.length > 0 ? options.entries : undefined,
      })
    : null
  const tsConfigFilePath = discovered?.tsConfigFilePath ?? resolveTsConfig(root)
  const project = new Project({ tsConfigFilePath })
  const effectiveSpans = options.spans.length > 0 ? options.spans : (discovered?.spans ?? [])
  for (const span of effectiveSpans) {
    const abs = path.resolve(root, span)
    if (existsSync(abs)) project.addSourceFilesAtPaths(abs.includes("*") ? abs : path.join(abs, "**/*.{ts,tsx}"))
  }
  const cnModule = explicitCn ?? discovered?.cnModule ?? findCnModule(project)
  const allSourceFiles = project.getSourceFiles()
  const entryFiles = findEntryFiles(project, entryGlobsFor(options))
  const reachableFiles = computeReachableFiles(
    project,
    entryFiles.length > 0 ? entryFiles : allSourceFiles.map((s) => s.getFilePath()).filter((f) => !isTestFile(f)),
  )
  if (cnModule) reachableFiles.add(path.resolve(cnModule))

  const excludedFilesWithCn: { file: string; count: number }[] = []
  for (const sf of allSourceFiles) {
    const fp = sf.getFilePath()
    if (reachableFiles.has(fp) || isTestFile(fp)) continue
    const rep = analyzeFile(sf)
    if (rep.calls.length > 0) excludedFilesWithCn.push({ file: fp, count: rep.calls.length })
  }
  return { project, discovered, tsConfigFilePath, effectiveSpans, cnModule, totalFiles: allSourceFiles.length, entryFiles, reachableFiles, excludedFilesWithCn }
}

const runWholeProgram = (root: string, ctx: CliContext, options: CliOptions): Promise<DivergenceAnalysis> =>
  withSilentConsole(() =>
    analyzeDivergences({
      root,
      spans: ctx.effectiveSpans,
      tsConfigFilePath: ctx.tsConfigFilePath,
      cnModule: ctx.cnModule ?? undefined,
      exportName: options.exportName,
      maxDepth: options.maxDepth,
      maxContexts: options.maxContexts,
      routeGlobs: routeGlobsFor(options),
      entryGlobs: entryGlobsFor(options),
      includeFiles: ctx.reachableFiles,
      project: ctx.project,
      discovered: ctx.discovered,
    }),
  )

function keptSummaryLines(kept: DivergenceAnalysis["kept"], c: Record<CompilePlan["type"], number>): string[] {
  const compiled = c.literal + c.passthrough + c.join + c.conditional + c.table
  return [
    `Sites still shipping runtime merge machinery: ${kept.total}`,
    `  in components that are rendered:            ${kept.rendered}  (the number to drive to zero)`,
    `  in unused exports (tree-shaken by bundler): ${kept.unused}`,
    ...(kept.unattributed > 0 ? [`  unattributed (not in a component):          ${kept.unattributed}`] : []),
    `  compiled: ${compiled}  (${c.literal} literal, ${c.passthrough} passthrough, ${c.join} join, ${c.conditional} conditional, ${c.table} table)`,
  ]
}

function coveredCallKeys(reports: FileReport[], analysis: DivergenceAnalysis | null): Set<string> {
  const covered = new Set<string>()
  for (const r of reports) for (const c of r.calls) if (c.staticArgs !== null) covered.add(`${c.file}\u0000${c.line}`)
  if (analysis?.routeRooted) for (const [k, s] of analysis.byKey) if (s === "static") covered.add(k)
  return covered
}

async function main(): Promise<void> {
  const { command, options } = parseArgs(process.argv.slice(2))
  if (command !== "analyze" && command !== "build") {
    process.stdout.write(usage())
    process.exit(command ? 1 : 0)
  }

  const root = path.resolve(process.cwd(), options.root)
  const ctx = loadContext(root, options)
  console.log(`Reachable files: ${ctx.reachableFiles.size} / ${ctx.totalFiles} (${ctx.entryFiles.length} entry points)`)
  if (ctx.cnModule) console.log(`merge fn module: ${relative(root, ctx.cnModule)} (excluded from analysis)`)
  if (ctx.excludedFilesWithCn.length > 0) {
    console.log(`\nWarning: ${ctx.excludedFilesWithCn.length} excluded files contain cn() calls (not imported by any entry point):`)
    for (const item of ctx.excludedFilesWithCn.slice(0, COMPACT_CAP)) console.log(`  ${relative(root, item.file)} (${item.count} calls)`)
    if (ctx.excludedFilesWithCn.length > COMPACT_CAP) console.log(`  …and ${ctx.excludedFilesWithCn.length - COMPACT_CAP} more`)
  }

  const reports = analyzeProject(ctx.project, {
    excludeFiles: ctx.cnModule ? new Set([ctx.cnModule]) : undefined,
    includeFiles: ctx.reachableFiles,
  })
  const summary = summarize(reports)

  if (command === "build") {
    process.stdout.write(renderReport(summary) + "\n")
    return build(root, ctx, reports, options)
  }

  let analysis: DivergenceAnalysis | null = null
  if (ctx.cnModule) {
    try {
      analysis = await runWholeProgram(root, ctx, options)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (options.out) {
        process.stderr.write(`error: whole-program analysis failed: ${msg}\n`)
        process.exit(1)
      }
      process.stderr.write(`(skipped whole-program analysis: cn module could not be loaded: ${msg})\n`)
    }
  } else if (options.out) {
    process.stderr.write("error: could not discover a cn module — pass --cn-module\n")
    process.exit(1)
  }

  const covered = coveredCallKeys(reports, analysis)
  const effectiveFiles = analysis?.routeRooted
    ? reports.filter((r) => r.calls.length > 0 && r.calls.every((c) => covered.has(`${c.file}\u0000${c.line}`))).length
    : undefined

  process.stdout.write(renderReport(summary, analysis?.routeRooted ? analysis.status : undefined, effectiveFiles) + "\n")
  if (analysis) printDivergenceSummary(root, analysis, options)
  if (options.list) {
    const files = fullyFoldableFiles(reports)
    if (files.length > 0) console.log("\nFully foldable files:\n" + files.map((f) => `  ${relative(root, f)}`).join("\n"))
  }
  printSiteDetails(reports, root, covered, options.verbose)

  if (options.out && analysis) {
    const out = path.resolve(process.cwd(), options.out)
    await mkdir(path.dirname(out), { recursive: true })
    const { byKey: _byKey, program: _program, ...json } = analysis
    await writeFile(out, JSON.stringify(json, null, 2) + "\n")
    console.log(`\nWrote analysis report to ${out}`)
  }
}

function printDivergenceSummary(root: string, analysis: DivergenceAnalysis, options: CliOptions): void {
  const { report, stats, routes, useSites } = analysis
  const skipped = stats.depthSkipped || stats.contextSkipped ? `  (skipped: ${stats.depthSkipped} depth, ${stats.contextSkipped} context)` : ""
  const lines = [
    ...keptSummaryLines(analysis.kept, analysis.compiledByType),
    "",
    `Divergence walk: ${stats.observations} observations, ${report.divergences.length} divergences, ${report.groups.length} conflict groups${skipped}`,
  ]

  if (useSites) {
    const r = useSites.report
    const poison = [...r.poisonedByReason.entries()].filter(([, d]) => d.components > 0).sort((a, b) => b[1].components - a[1].components)
    lines.push(`Components: ${r.totalComponents}  (${r.fullyResolvableCount} resolvable -> ${r.fullyResolvableCnCalls} cn() sites, ${r.noUseSitesCount} no use sites -> ${r.noUseSitesCnCalls} cn() sites)`)
    if (poison.length > 0) {
      lines.push("  poisoned by reason:", ...poison.map(([reason, d]) => `    ${reason.padEnd(28)}: ${d.components} -> ${d.cnCalls} cn() sites`))
    }
  }

  if (report.groups.length > 0) {
    const limit = options.verbose ? report.groups.length : COMPACT_CAP * 2
    lines.push("", "Conflict groups (dropped < winner):", ...report.groups.slice(0, limit).map((g) => `  ${g}`))
    if (report.groups.length > limit) lines.push(`  …and ${report.groups.length - limit} more (pass --verbose to list all)`)
  }

  if (routes.length > 0) {
    if (options.routes || options.verbose) {
      lines.push("", `Route class maps (${routes.length} routes):`)
      for (const route of routes) {
        lines.push(`  ${route.route}  ${relative(root, route.file)}`)
        for (const comp of route.components) {
          lines.push(`    ${comp.component}${comp.dynamicCalls > 0 ? `  [+${comp.dynamicCalls} dynamic]` : ""}  ${relative(root, comp.file)}`)
          if (comp.merged.length > 0) lines.push(`      ${comp.merged.join(" | ")}`)
        }
      }
    } else {
      lines.push(`Routes: ${routes.length} (pass --routes to print class maps)`)
    }
  }

  if (report.divergences.length > 0) {
    const sorted = [...report.divergences].sort((a, b) => b.count - a.count)
    const limit = options.verbose ? DIVERGENCE_CAP : COMPACT_CAP
    lines.push("", `Divergences (top ${Math.min(limit, sorted.length)} of ${sorted.length} by occurrence):`)
    for (const d of sorted.slice(0, limit)) {
      if (options.verbose) lines.push(`  ${d.count}x ${d.at}  ${relative(root, d.file)}:${d.line}`, `      raw:    ${d.raw}`, `      merged: ${d.merged}`)
      else lines.push(`  ${d.count}x ${d.at} (${relative(root, d.file)}:${d.line})  ${d.raw} -> ${d.merged}`)
    }
    if (sorted.length > limit) lines.push(`  …and ${sorted.length - limit} more (pass --verbose for details)`)
  }

  if (stats.roots === 0) lines.push("", "No components found — nothing to evaluate.")
  console.log(lines.join("\n"))
}

function printSiteDetails(reports: FileReport[], root: string, covered: ReadonlySet<string>, verbose: boolean): void {
  const dynamic = reports.flatMap((r) =>
    r.calls
      .filter((c) => c.staticArgs === null && c.dynamicReason && !covered.has(`${r.file}\u0000${c.line}`))
      .map((c) => ({ file: r.file, line: c.line, text: c.dynamicReason! })),
  )
  const advised = reports.flatMap((r) => r.advice.map((a) => ({ file: a.file, line: a.line, text: a.message })))

  if (verbose) {
    for (const [title, items] of [["Dynamic cn() calls (kept at runtime):", dynamic], ["Advised (className not routed through cn()):", advised]] as const) {
      if (items.length === 0) continue
      console.log(`\n${title}`)
      for (const item of items) console.log(`  ${relative(root, item.file)}:${item.line} — ${item.text}`)
    }
    return
  }

  if (dynamic.length > 0) {
    const byFile = new Map<string, number>()
    const byReason = new Map<string, number>()
    for (const item of dynamic) {
      byFile.set(item.file, (byFile.get(item.file) ?? 0) + 1)
      byReason.set(item.text, (byReason.get(item.text) ?? 0) + 1)
    }
    const topFiles = [...byFile.entries()].sort((a, b) => b[1] - a[1])
    const topReasons = [...byReason.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
    console.log(`\nDynamic cn() calls kept at runtime: ${dynamic.length} across ${byFile.size} files (pass --verbose for per-site details)`)
    for (const [file, count] of topFiles.slice(0, COMPACT_CAP)) console.log(`  ${relative(root, file)} (${count})`)
    if (topFiles.length > COMPACT_CAP) console.log(`  …and ${topFiles.length - COMPACT_CAP} more files`)
    console.log(`  top reasons: ${topReasons.map(([r, n]) => `${r} (${n})`).join(", ")}`)
  }
  if (advised.length > 0) {
    console.log(`\nAdvised (className not routed through cn()): ${advised.length} sites across ${new Set(advised.map((a) => a.file)).size} files (pass --verbose to list)`)
  }
}

async function build(root: string, ctx: CliContext, reports: FileReport[], options: CliOptions): Promise<void> {
  if (!ctx.cnModule) {
    process.stderr.write("error: could not discover a cn module — pass --cn-module\n")
    process.exit(1)
  }

  const { fn: cn, hash: cnModuleHash } = await loadCn(ctx.cnModule, options.exportName, ctx.tsConfigFilePath)
  console.log(`\nLoaded merge fn "${options.exportName}" from ${relative(root, ctx.cnModule)} (hash ${cnModuleHash.slice(0, 8)})`)

  const out = path.resolve(options.out ?? "dist/optimised")
  const reportByFile = new Map(reports.map((r) => [r.file, r]))
  let coverage: DivergenceAnalysis | null = null
  try {
    coverage = await runWholeProgram(root, ctx, options)
  } catch (err) {
    process.stderr.write(`(planned-fold pass skipped: ${err instanceof Error ? err.message : String(err)})\n`)
  }
  const hints = coverage?.foldHints ?? null

  const resolver = coverage
    ? buildResolver(coverage.tokens, cn, {
        pruneSingletons: options.pruneSingletons,
        cacheDir: options.cache ? defaultCacheDir(root) : undefined,
        cnHash: coverage.cnModuleHash,
      })
    : null
  const resolution = resolver ? validateResolver(resolver.resolve, coverage!.keptDivergences) : null
  const canReplaceMerge =
    resolver !== null && resolution !== null && resolution.failed === 0 && coverage!.tokens.length > 0 &&
    (coverage!.keptDivergences.length > 0 || coverage!.kept.total > 0)
  if (resolver && resolution) {
    console.log(`Resolver: ${resolution.passed}/${resolution.total} observations match (${buildFamilies(coverage!.report.groups).length} conflict families, ${coverage!.tokens.length} class tokens).`)
    if (resolution.failed > 0) {
      console.log("  NOT replacing the merge fn — the resolver deviates on: ")
      for (const f of resolution.failures.slice(0, COMPACT_CAP)) console.log(`    raw:    ${f.raw}\n    expect: ${f.expected}\n    got:    ${f.got}`)
    } else if (canReplaceMerge) {
      console.log("  replacing cn() with the trimmed resolver (removes tailwind-merge import).")
    }
  }

  const compiledByType: Record<CompilePlan["type"], number> = { literal: 0, passthrough: 0, join: 0, conditional: 0, table: 0, keep: 0 }
  const elided: string[] = []
  let written = 0
  let cnModuleRewritten = false
  let twReferences = 0

  for (const sourceFile of ctx.project.getSourceFiles()) {
    const fp = sourceFile.getFilePath()
    if (!ctx.reachableFiles.has(fp)) continue
    const report = reportByFile.get(fp)
    const source = await readFile(fp, "utf8")
    let result: ReturnType<typeof transformSourceFile> | undefined
    if (report) {
      const warn = console.warn
      console.warn = () => {}
      try {
        const plans = hints ? planFile(sourceFile, report.calls, cn, hints, declaredNames(sourceFile)) : undefined
        if (plans) for (const plan of plans.values()) compiledByType[plan.type]++
        result = transformSourceFile(source, sourceFile, cn, plans)
      } finally {
        console.warn = warn
      }
    }
    let code = result?.code ?? source
    if (canReplaceMerge && samePath(safeRealpath(fp), safeRealpath(ctx.cnModule))) {
      const rewritten = transformCnModule(source, sourceFile, options.exportName, resolver!.source)
      if (rewritten) {
        code = rewritten.code
        cnModuleRewritten = true
      } else {
        process.stderr.write("  (cn module shape unexpected — kept original, tailwind-merge imports remain)\n")
      }
    }
    if (/import\s+.*(?:tailwind-merge|clsx)/.test(code)) twReferences++

    const rel = relative(root, fp)
    const dest = path.join(out, rel)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, code)
    written++
    if (result?.importsElided) elided.push(rel)
  }

  for (const rel of elided) console.log(`  elided cn import:  ${rel}`)
  console.log(`\nWrote ${written} transformed files to ${out}; elided imports in ${elided.length}.`)
  if (cnModuleRewritten) console.log("  cn module: rewritten with the trimmed resolver — tailwind-merge/clsx imports are gone.")
  if (twReferences > 0) console.log(`  remaining tailwind-merge/clsx imports in output: ${twReferences} files.`)
  if (hints && coverage) console.log(keptSummaryLines(coverage.kept, compiledByType).join("\n"))
}

main().catch((err) => {
  process.stderr.write(`error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(1)
})
