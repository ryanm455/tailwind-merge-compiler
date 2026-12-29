import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { createJiti } from "jiti"
import { Node, Project, SyntaxKind, type CallExpression } from "ts-morph"
import { analyzeFile, analyzeProject } from "../analyzer/analyze"
import { discoverWorkspaceContext, type WorkspaceDiscovery } from "../analyzer/fastScan"
import { findCnModule, resolveModuleSpecifier } from "../analyzer/imports"
import type { FileReport } from "../analyzer/ir"
import { computeReachableFiles, findEntryFiles, isTestFile } from "../analyzer/reachability"
import { loadCn, type CnFn } from "../config/loadCn"
import {
  parseToken,
  scanScopedFrontierTokens,
  type CharRange,
  type ScopedFrontierFile,
} from "../resolver/generate"
import { buildFoldHints, declaredNames, planFile, type CompilePlan, type FoldHints } from "../transform/plan"
import { resolveTsConfig } from "../utils/paths"
import { DivergenceProgram, type DivergenceStats, type ObservedCall } from "./analyze"
import { buildReport, buildRouteMaps, classifyCalls, type CallStatus, type DivergenceReport, type RouteClassMap } from "./report"
import { buildUseSiteIndex, findEnclosingComponent, type UseSiteIndex } from "./useSites"

export * from "./useSites"
export * from "../analyzer/reachability"

export const DEFAULT_ROUTE_GLOBS = [
  "**/app/**/page.{ts,tsx}",
  "**/src/app/**/page.{ts,tsx}",
  "**/pages/**/page.{ts,tsx}",
  "**/app/**/layout.{ts,tsx}",
  "**/src/app/**/layout.{ts,tsx}",
  "**/app/**/template.{ts,tsx}",
  "**/src/app/**/template.{ts,tsx}",
  "**/routes/**/*.{ts,tsx}",
  "**/src/routes/**/*.{ts,tsx}",
]

export type DivergenceInput = {
  root: string
  spans?: string[]
  tsConfigFilePath?: string
  cnModule?: string
  exportName?: string
  maxDepth?: number
  maxContexts?: number
  /** Route globs for the root selection. When set, only components in matching files act as roots. */
  routeGlobs?: string[]
  /** Entry globs for computing transitively reachable modules. */
  entryGlobs?: string[]
  /** Explicit reachable files set (overrides entry discovery when provided). */
  includeFiles?: ReadonlySet<string>
  /** Reuse an existing `ts-morph` Project instead of creating a second one. */
  project?: Project
  /** Reuse a prior `discoverWorkspaceContext` result instead of re-walking the repo. */
  discovered?: WorkspaceDiscovery | null
}

export type ExcludedCnFile = { file: string; count: number }

export type KeptSplit = {
  total: number
  rendered: number
  unused: number
  unattributed: number
}

export type DivergenceAnalysis = {
  report: DivergenceReport
  stats: DivergenceStats
  totalCalls: number
  staticCalls: number
  status: CallStatus
  routes: RouteClassMap[]
  byKey: Map<string, "static" | "dynamic" | "unused">
  routeRooted: boolean
  foldHints: FoldHints
  tokens: string[]
  keptDivergences: DivergenceReport["divergences"]
  cnModuleHash: string
  useSites: UseSiteIndex
  program: DivergenceProgram
  reachableFiles: number
  totalFiles: number
  excludedFilesWithCn: ExcludedCnFile[]
  kept: KeptSplit
  compiledByType: Record<CompilePlan["type"], number>
}

/** Create a lean `ts-morph` Project without eager tsconfig scanning, lib loading, or dep resolution. */
export function createLeanProject(tsConfigFilePath?: string): Project {
  return new Project({
    tsConfigFilePath,
    skipAddingFilesFromTsConfig: true,
    skipFileDependencyResolution: true,
    skipLoadingLibFiles: true,
  })
}

/**
 * Run the divergence analyser over a project. By default every registered
 * component is evaluated as a root with an empty context. With `routeGlobs`,
 * only route pages act as roots and the walk reports per-route class maps.
 */
export async function analyzeDivergences(input: DivergenceInput): Promise<DivergenceAnalysis> {
  const root = path.resolve(input.root)
  const hasExplicitSpans = Boolean(input.spans && input.spans.length > 0)
  const shouldDiscover =
    input.discovered === undefined && (!input.cnModule || (!hasExplicitSpans && !input.includeFiles))
  const discovered =
    input.discovered !== undefined
      ? input.discovered
      : shouldDiscover
        ? discoverWorkspaceContext(root, {
            tsConfigFilePath: input.tsConfigFilePath,
            cnModule: input.cnModule,
            exportName: input.exportName,
            entryGlobs: input.entryGlobs,
          })
        : null
  const tsConfigFilePath = input.tsConfigFilePath ?? discovered?.tsConfigFilePath ?? resolveTsConfig(root)

  const usingDiscovered =
    !input.project &&
    !input.includeFiles &&
    !input.cnModule &&
    !hasExplicitSpans &&
    discovered !== null &&
    discovered.reachableFiles.length > 0

  const project = input.project ?? (usingDiscovered ? createLeanProject(tsConfigFilePath) : new Project({ tsConfigFilePath }))
  if (usingDiscovered) {
    project.addSourceFilesAtPaths(discovered.reachableFiles)
  }

  const cnModulePath = input.cnModule
    ? path.resolve(input.cnModule)
    : (discovered?.cnModule ?? findCnModule(project))
  if (!cnModulePath) throw new Error("could not discover a cn module — pass --cn-module")

  if (!usingDiscovered) {
    const spans = hasExplicitSpans ? input.spans! : (!input.includeFiles ? (discovered?.spans ?? []) : [])
    for (const span of spans) {
      const abs = path.resolve(root, span)
      if (existsSync(abs)) {
        project.addSourceFilesAtPaths(abs.includes("*") ? abs : path.join(abs, "**/*.{ts,tsx}"))
      }
    }
  }

  const allSourceFiles = project.getSourceFiles()
  const totalFiles = allSourceFiles.length

  let includeFiles: ReadonlySet<string>
  if (input.includeFiles) {
    includeFiles = input.includeFiles
  } else if (usingDiscovered) {
    includeFiles = new Set(allSourceFiles.map((s) => s.getFilePath()))
  } else if (input.entryGlobs && input.entryGlobs.length > 0) {
    const entryFiles = findEntryFiles(project, input.entryGlobs)
    const seeds = entryFiles.length > 0
      ? entryFiles
      : allSourceFiles.map((s) => s.getFilePath()).filter((f) => !isTestFile(f))
    const reachable = computeReachableFiles(project, seeds)
    reachable.add(path.resolve(cnModulePath))
    includeFiles = reachable
  } else {
    includeFiles = new Set(allSourceFiles.map((s) => s.getFilePath()).filter((f) => !isTestFile(f)))
  }

  const excludedFilesWithCn: ExcludedCnFile[] = []
  for (const sf of allSourceFiles) {
    const fp = sf.getFilePath()
    if (!includeFiles.has(fp) && !isTestFile(fp)) {
      const rep = analyzeFile(sf)
      if (rep.calls.length > 0) excludedFilesWithCn.push({ file: fp, count: rep.calls.length })
    }
  }

  const { fn: cn, hash: cnModuleHash } = await loadCn(cnModulePath, input.exportName ?? "cn", tsConfigFilePath)
  const cvaSpans = hasExplicitSpans ? input.spans! : (discovered?.spans ?? [])
  const cva = await loadOptionalCva(root, [cnModulePath, ...cvaSpans.map((s) => path.resolve(root, s))])

  const program = new DivergenceProgram(project, {
    cn,
    cva,
    cnModulePath,
    maxDepth: input.maxDepth,
    maxContexts: input.maxContexts,
    includeFiles,
  })
  program.warm(includeFiles)

  const reports = analyzeProject(project, { excludeFiles: new Set([cnModulePath]), includeFiles })
  const totalCalls = reports.reduce((sum, r) => sum + r.calls.length, 0)
  const staticCalls = reports.reduce((sum, r) => sum + r.calls.filter((c) => c.staticArgs !== null).length, 0)
  const useSites = buildUseSiteIndex(program, project, cnModulePath, includeFiles)

  let perRoot: Map<string, ObservedCall[]> | undefined
  let routeObservations: ObservedCall[] = []
  if (input.routeGlobs) {
    const roots = program.routeRoots(input.routeGlobs)
    if (roots.length > 0) {
      perRoot = program.runRoutes(roots)
      routeObservations = [...perRoot.values()].flat()
    }
  }
  const routeRooted = perRoot !== undefined
  const routeWalkDynamic = routeRooted ? new Map(program.dynamicByCall) : null

  const allObservations = [...routeObservations, ...program.runUseSites(useSites), ...program.runAll()]
  const observations = routeRooted ? routeObservations : allObservations

  const routes = perRoot ? buildRouteMaps(perRoot, program.dynamicByRoute) : []
  const effectiveDynamic = routeWalkDynamic ?? program.dynamicByCall
  const { status, byKey } = classifyCalls(observations, effectiveDynamic, totalCalls)
  const resolvableComponents = new Set(useSites.fullyResolvable.map((c) => c.key))
  const foldHints = buildFoldHints(allObservations, effectiveDynamic, program.dynamicFromCall, cn, resolvableComponents)
  const {
    compiledByType,
    kept,
    keptFiles,
    keptCallLines,
    keptCallRangesByFile,
    keptComponentKeys,
    fallbackHelperNames,
    fallbackHelperTargets,
  } = computeKeptSplit(project, reports, cn, foldHints, useSites, program, includeFiles)

  const keptObservations =
    kept.total > 0 ? allObservations.filter((o) => keptCallLines.has(`${o.file}:${o.line}`)) : []
  const keptDivergences = buildReport(keptObservations).divergences

  const frontierTokens =
    keptFiles.size > 0
      ? collectScopedFrontierTokens(
          project,
          program,
          allSourceFiles,
          includeFiles,
          cnModulePath,
          useSites,
          keptCallRangesByFile,
          keptComponentKeys,
          fallbackHelperNames,
          fallbackHelperTargets,
        )
      : []

  return {
    report: buildReport(observations),
    stats: program.stats,
    totalCalls,
    staticCalls,
    status,
    routes,
    byKey,
    routeRooted,
    foldHints,
    tokens: distinctTokens(keptObservations, frontierTokens),
    keptDivergences,
    cnModuleHash,
    useSites,
    program,
    reachableFiles: includeFiles.size,
    totalFiles,
    excludedFilesWithCn,
    kept,
    compiledByType,
  }
}

export function computeKeptSplit(
  project: Project,
  reports: FileReport[],
  cn: CnFn,
  hints: FoldHints,
  useSites: UseSiteIndex,
  program: DivergenceProgram,
  includeFiles?: ReadonlySet<string>,
): {
  compiledByType: Record<CompilePlan["type"], number>
  kept: KeptSplit
  keptFiles: Set<string>
  keptCallLines: Set<string>
  keptCallRangesByFile: Map<string, CharRange[]>
  keptComponentKeys: Set<string>
  fallbackHelperNames: Set<string>
  fallbackHelperTargets: Map<string, Set<string>>
} {
  const compiledByType: Record<CompilePlan["type"], number> = {
    literal: 0, passthrough: 0, join: 0, conditional: 0, table: 0, keep: 0,
  }
  const kept: KeptSplit = { total: 0, rendered: 0, unused: 0, unattributed: 0 }
  const keptFiles = new Set<string>()
  const keptCallLines = new Set<string>()
  const keptCallRangesByFile = new Map<string, CharRange[]>()
  const keptComponentKeys = new Set<string>()
  const fallbackHelperNames = new Set<string>()
  const fallbackHelperTargets = new Map<string, Set<string>>()

  for (const report of reports) {
    if ((includeFiles && !includeFiles.has(report.file)) || report.calls.length === 0) continue
    const sf = project.getSourceFile(report.file)
    if (!sf) continue
    const plans = planFile(sf, report.calls, cn, hints, declaredNames(sf))
    let byStart: Map<number, CallExpression> | undefined

    for (const [start, plan] of plans) {
      compiledByType[plan.type]++
      if (plan.type !== "keep") continue
      kept.total++
      keptFiles.add(report.file)
      if (!byStart) {
        byStart = new Map()
        for (const c of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) byStart.set(c.getStart(), c)
      }
      const callNode = byStart.get(start)
      if (callNode) {
        keptCallLines.add(`${report.file}:${callNode.getStartLineNumber()}`)
        let ranges = keptCallRangesByFile.get(report.file)
        if (!ranges) { ranges = []; keptCallRangesByFile.set(report.file, ranges) }
        ranges.push({ start, end: callNode.getEnd() })
      }
      const comp = callNode ? findEnclosingComponent(callNode, report.file, program) : null
      if (!comp) {
        kept.unattributed++
        const helperName = callNode ? findEnclosingHelperName(callNode) : null
        if (helperName) {
          fallbackHelperNames.add(helperName)
          let names = fallbackHelperTargets.get(report.file)
          if (!names) { names = new Set(); fallbackHelperTargets.set(report.file, names) }
          names.add(helperName)
        }
      } else {
        keptComponentKeys.add(comp.key)
        if ((useSites.components.get(comp.key)?.useSites.length ?? 0) > 0) kept.rendered++
        else kept.unused++
      }
    }
  }
  return {
    compiledByType,
    kept,
    keptFiles,
    keptCallLines,
    keptCallRangesByFile,
    keptComponentKeys,
    fallbackHelperNames,
    fallbackHelperTargets,
  }
}

function findEnclosingHelperName(callNode: CallExpression): string | null {
  for (let cur = callNode.getParent(); cur; cur = cur.getParent()) {
    if (Node.isFunctionDeclaration(cur)) return cur.getName() ?? null
    if (Node.isVariableDeclaration(cur)) {
      const nameNode = cur.getNameNode()
      if (Node.isIdentifier(nameNode)) return nameNode.getText()
    }
    if (Node.isSourceFile(cur)) break
  }
  return null
}

function collectScopedFrontierTokens(
  project: Project,
  program: DivergenceProgram,
  allSourceFiles: ReturnType<Project["getSourceFiles"]>,
  includeFiles: ReadonlySet<string>,
  cnModulePath: string,
  useSites: UseSiteIndex,
  keptCallRangesByFile: Map<string, CharRange[]>,
  keptComponentKeys: Set<string>,
  fallbackHelperNames: Set<string>,
  fallbackHelperTargets: Map<string, Set<string>>,
): string[] {
  const propUseSiteLinesByFile = new Map<string, number[]>()
  const fallbackComponentNames = new Set<string>()
  const fallbackComponentTargets = new Map<string, Set<string>>()

  const visitedCompKeys = new Set<string>()
  const queue = [...keptComponentKeys]
  for (let i = 0; i < queue.length; i++) {
    const key = queue[i]
    if (visitedCompKeys.has(key)) continue
    visitedCompKeys.add(key)
    const summary = useSites.components.get(key)
    if (!summary) continue

    for (const site of summary.useSites) {
      let lines = propUseSiteLinesByFile.get(site.file)
      if (!lines) { lines = []; propUseSiteLinesByFile.set(site.file, lines) }
      lines.push(site.line)
      if (site.status.type === "unresolved" && site.status.reason === "forwarded-prop" && site.status.forwardedFrom) {
        queue.push(site.status.forwardedFrom)
      }
    }

    if (summary.status.type === "poisoned") {
      if (summary.name) fallbackComponentNames.add(summary.name)
      let targets = fallbackComponentTargets.get(summary.file)
      if (!targets) { targets = new Set(); fallbackComponentTargets.set(summary.file, targets) }
      targets.add(summary.name)
      const defExp = program.resolveExport(summary.file, "default")
      if (defExp.kind === "component" && defExp.fn.key === summary.key) targets.add("default")
    }
  }

  const files: ScopedFrontierFile[] = []
  for (const sf of allSourceFiles) {
    const filePath = sf.getFilePath()
    if (!includeFiles.has(filePath) || filePath === cnModulePath) continue
    files.push({
      filePath,
      source: sf.getFullText(),
      keptCallRanges: keptCallRangesByFile.get(filePath),
      propUseSiteLines: propUseSiteLinesByFile.get(filePath),
    })
  }

  return scanScopedFrontierTokens({
    files,
    resolveImport: (from, spec) => resolveModuleSpecifier(project, spec, from),
    fallbackComponentNames,
    fallbackComponentTargets,
    fallbackHelperNames,
    fallbackHelperTargets,
    cnModulePath,
  })
}

async function loadOptionalCva(
  root: string,
  extraBases: string[] = [],
): Promise<((base: string, config: unknown) => (opts: Record<string, unknown>) => string) | null> {
  let cvaPath: string | null = null
  const bases = [
    path.join(root, "package.json"),
    ...extraBases.map((b) => (path.extname(b) ? b : path.join(b, "package.json"))),
    path.join(process.cwd(), "package.json"),
  ]
  for (const base of bases) {
    try {
      cvaPath = createRequire(base).resolve("class-variance-authority")
      break
    } catch {
      // Optional peer dependency: try next resolution base.
    }
  }
  if (!cvaPath) return null
  try {
    const cvaMod = await createJiti(cvaPath, { interopDefault: true }).import<Record<string, unknown>>(cvaPath)
    const fn = cvaMod.cva ?? cvaMod.default
    if (typeof fn === "function") return fn as (base: string, config: unknown) => (opts: Record<string, unknown>) => string
  } catch {
    // Returning null marks cva calls dynamic instead of fabricating base-only output.
  }
  return null
}

/** Distinct modifier-stripped class tokens across observed `cn()` calls and frontier tokens. */
function distinctTokens(observations: Iterable<ObservedCall>, frontierTokens: Iterable<string> = []): string[] {
  const seen = new Set<string>()
  for (const obs of observations) {
    for (const token of obs.raw.split(/\s+/)) {
      if (token) seen.add(parseToken(token).base)
    }
  }
  for (const base of frontierTokens) seen.add(base)
  return [...seen].sort()
}
