import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import type { Project } from "ts-morph"
import { analyzeFile } from "./analyzer/analyze"
import { discoverWorkspaceContext } from "./analyzer/fastScan"
import { findCnModule } from "./analyzer/imports"
import { defaultCacheDir } from "./config/cache"
import { loadCn, type CnFn } from "./config/loadCn"
import { analyzeDivergences, createLeanProject, DEFAULT_ROUTE_GLOBS } from "./divergence"
import { applyReport, type TransformOptions } from "./index"
import { buildResolver, transformCnModule, validateResolver } from "./resolver/generate"
import { declaredNames, planFile, type FoldHints } from "./transform/plan"
import { isNodeModulePath, resolveTsConfig, safeRealpath, samePath } from "./utils/paths"

const EMPTY_HINTS: FoldHints = { singleMerged: new Map(), neverDroppedTokens: new Map() }
const BARE_CN_IMPORT_RE = /from\s+["']cn["']/
const BASE_MERGE_TOKEN_RE = /\b(?:cn|twMerge)\b|tailwind-merge|["']cn(?:\/(?:config|engine))?["']/

export type CompilerSessionOptions = TransformOptions & {
  root: string
  cn?: CnFn
  cnModule?: string
  exportName?: string
  spans?: string[]
  routeGlobs?: string[]
  entryGlobs?: string[]
  wholeProgram?: boolean
  replaceCnModule?: boolean
  pruneSingletons?: boolean
  cache?: boolean
  cacheDir?: string
}

export type CompilerSessionMap = ReturnType<import("magic-string").MagicString["generateMap"]>

export type ResolverSummary = {
  replaced: boolean
  tokens?: number
  groups?: number
  reason?: "disabled" | "no-cn-module" | "no-tokens" | "validation-failed" | "skipped"
}

export type TransformStats = {
  folded: number
  total: number
}

export type CompilerSession = {
  readonly root: string
  readonly cnModule: string | null
  readonly exportName: string
  readonly tsConfigFilePath: string | undefined
  readonly spans: string[]
  readonly wholeProgram: boolean
  readonly foldHints: FoldHints
  readonly resolverSource: string | null
  readonly resolverSummary: ResolverSummary | null
  transform(
    source: string,
    filePath: string,
    onStats?: (stats: TransformStats) => void,
  ): { code: string; map: CompilerSessionMap | null } | null
}

const sessionCache = new Map<string, Promise<CompilerSession>>()
const cnFnIds = new WeakMap<CnFn, number>()
let nextCnFnId = 1

function getCnFnId(fn: CnFn | undefined): number {
  if (!fn) return 0
  let id = cnFnIds.get(fn)
  if (id === undefined) cnFnIds.set(fn, (id = nextCnFnId++))
  return id
}

/** Clear the module-level session cache (intended for tests). */
export function clearSessionCache(): void {
  sessionCache.clear()
}

/** Return a cached compiler session keyed by serialized options. */
export function getCompilerSession(options: CompilerSessionOptions): Promise<CompilerSession> {
  const root = path.resolve(options.root)
  const exportName = options.exportName ?? "cn"
  const rawTsConfig = options.tsConfigFilePath ? path.resolve(root, options.tsConfigFilePath) : undefined
  const rawCnModule = options.cnModule ? path.resolve(root, options.cnModule) : undefined
  const wholeProgram = options.wholeProgram ?? process.env.NODE_ENV === "production"
  const replaceCnModule = options.replaceCnModule !== false
  const pruneSingletons = options.pruneSingletons !== false
  const cache = options.cache !== false
  const cacheDir = options.cacheDir ? path.resolve(root, options.cacheDir) : defaultCacheDir(root)
  const routeGlobs = options.routeGlobs ?? DEFAULT_ROUTE_GLOBS

  const key = JSON.stringify([
    root, rawCnModule ?? null, exportName, rawTsConfig ?? null, options.spans ?? null,
    routeGlobs, options.entryGlobs ?? null, wholeProgram, replaceCnModule,
    pruneSingletons, cache, cacheDir, getCnFnId(options.cn),
  ])

  let pending = sessionCache.get(key)
  if (!pending) {
    pending = createSession({
      root, cn: options.cn, rawCnModule, exportName, rawTsConfig,
      explicitSpans: options.spans, routeGlobs, entryGlobs: options.entryGlobs,
      wholeProgram, replaceCnModule, pruneSingletons, cache, cacheDir,
    })
    sessionCache.set(key, pending)
  }
  return pending
}

async function createSession(config: {
  root: string
  cn: CnFn | undefined
  rawCnModule: string | undefined
  exportName: string
  rawTsConfig: string | undefined
  explicitSpans: string[] | undefined
  routeGlobs: string[]
  entryGlobs: string[] | undefined
  wholeProgram: boolean
  replaceCnModule: boolean
  pruneSingletons: boolean
  cache: boolean
  cacheDir: string
}): Promise<CompilerSession> {
  const {
    root, exportName, rawTsConfig, rawCnModule, explicitSpans, routeGlobs,
    entryGlobs, wholeProgram, replaceCnModule, pruneSingletons, cache, cacheDir,
  } = config
  const hasExplicitSpans = Boolean(explicitSpans && explicitSpans.length > 0)
  const needsDiscovery = (!rawCnModule && !config.cn) || (wholeProgram && (!rawCnModule || !hasExplicitSpans))

  const discovered = needsDiscovery
    ? discoverWorkspaceContext(root, { tsConfigFilePath: rawTsConfig, cnModule: rawCnModule, exportName, entryGlobs })
    : null

  const tsConfigFilePath = rawTsConfig ?? discovered?.tsConfigFilePath ?? resolveTsConfig(root)
  const spans = hasExplicitSpans ? explicitSpans! : (discovered?.spans ?? [])
  const project = createLeanProject(tsConfigFilePath)
  const hasReachable = Boolean(discovered && discovered.reachableFiles.length > 0)
  if (wholeProgram && hasReachable) {
    project.addSourceFilesAtPaths(discovered!.reachableFiles)
    if (rawCnModule && !discovered!.reachableFiles.includes(rawCnModule)) {
      project.addSourceFileAtPathIfExists(rawCnModule)
    }
  }

  const cnModule = rawCnModule ?? discovered?.cnModule ?? findCnModule(project)
  let cn: CnFn
  let cnModuleForAnalysis = cnModule
  if (config.cn) {
    cn = config.cn
  } else if (cnModule) {
    cn = (await loadCn(cnModule, exportName, tsConfigFilePath)).fn
  } else if (usesBareCnPackage(project, discovered?.reachableFiles)) {
    try {
      const resolved = createRequire(path.join(root, "package.json")).resolve("cn")
      cn = (await loadCn(resolved, exportName, tsConfigFilePath)).fn
    } catch {
      throw new Error(`tailwind-merge-compiler found direct "cn" imports but could not resolve package "cn" from ${root}`)
    }
    cnModuleForAnalysis = null
  } else {
    throw new Error("tailwind-merge-compiler could not discover a cn module — pass cnModule or cn")
  }

  let foldHints: FoldHints = EMPTY_HINTS
  let resolverSource: string | null = null
  let resolverSummary: ResolverSummary | null = null
  if (wholeProgram) {
    if (!cnModuleForAnalysis) {
      resolverSummary = { replaced: false, reason: "no-cn-module" }
    } else {
      try {
        const includeFiles =
          !hasExplicitSpans && hasReachable
            ? new Set([...discovered!.reachableFiles, path.resolve(cnModuleForAnalysis)])
            : undefined
        const analysis = await analyzeDivergences({
          root, spans, tsConfigFilePath, cnModule: cnModuleForAnalysis, exportName,
          routeGlobs, entryGlobs, includeFiles, project, discovered,
        })
        foldHints = analysis.foldHints
        if (!replaceCnModule) {
          resolverSummary = { replaced: false, reason: "disabled" }
        } else if (analysis.tokens.length === 0) {
          resolverSummary = { replaced: false, reason: "no-tokens" }
        } else {
          const resolver = buildResolver(analysis.tokens, cn, {
            pruneSingletons,
            cacheDir: cache ? cacheDir : undefined,
            cnHash: analysis.cnModuleHash,
          })
          if (validateResolver(resolver.resolve, analysis.keptDivergences).failed === 0) {
            resolverSource = resolver.source
            resolverSummary = { replaced: true, tokens: analysis.tokens.length, groups: resolver.groups.length }
          } else {
            resolverSummary = { replaced: false, reason: "validation-failed" }
          }
        }
      } catch (err) {
        console.warn(
          `[tailwind-merge-compiler] whole-program pass skipped: ${err instanceof Error ? err.message : String(err)}`,
        )
        foldHints = EMPTY_HINTS
        resolverSource = null
        resolverSummary = { replaced: false, reason: "skipped" }
      }
    }
  }

  const realpathCache = new Map<string, string>()
  const cnModuleReal = cnModule !== null ? safeRealpath(cnModule, realpathCache) : null
  const mergeTokenRe = createMergeTokenMatcher(exportName)

  return {
    root, cnModule, exportName, tsConfigFilePath, spans, wholeProgram, foldHints, resolverSource, resolverSummary,
    transform(
      source: string,
      filePath: string,
      onStats?: (stats: TransformStats) => void,
    ): { code: string; map: CompilerSessionMap | null } | null {
      if (!filePath || filePath.includes("\0")) return null
      const real = safeRealpath(filePath.split(/[?#]/, 1)[0], realpathCache)
      if (isNodeModulePath(real) || !/\.[cm]?[jt]sx?$/.test(real)) return null

      if (cnModuleReal !== null && samePath(real, cnModuleReal)) {
        if (!resolverSource) return null
        const sourceFile = project.createSourceFile(real, source, { overwrite: true })
        const rewritten = transformCnModule(source, sourceFile, exportName, resolverSource)
        return rewritten && rewritten.code !== source ? { code: rewritten.code, map: null } : null
      }

      if (!mergeTokenRe.test(source)) return null
      const sourceFile = project.createSourceFile(real, source, { overwrite: true })
      const report = analyzeFile(sourceFile)
      if (report.calls.length === 0) return null
      const plans = planFile(sourceFile, report.calls, cn, foldHints, declaredNames(sourceFile))
      if (onStats) {
        const folded = report.calls.filter(
          (c) => c.staticArgs !== null || (plans.get(c.start)?.type ?? "keep") !== "keep",
        ).length
        onStats({ folded, total: report.calls.length })
      }
      const result = applyReport(source, sourceFile, report, cn, plans)
      return result.code === source ? null : { code: result.code, map: result.map }
    },
  }
}

function createMergeTokenMatcher(exportName: string): RegExp {
  if (exportName === "cn" || exportName === "twMerge") return BASE_MERGE_TOKEN_RE
  const escaped = exportName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`\\b(?:cn|twMerge|${escaped})\\b|tailwind-merge|["']cn(?:\\/(?:config|engine))?["']`)
}

function usesBareCnPackage(project: Project, reachableFiles?: string[]): boolean {
  const files = reachableFiles ?? project.getSourceFiles().map((sf) => sf.getFilePath())
  for (const filePath of files) {
    const sf = project.getSourceFile(filePath)
    if (sf) {
      if (
        sf.getImportDeclarations().some(
          (imp) =>
            imp.getModuleSpecifierValue() === "cn" &&
            imp.getNamedImports().some((n) => n.getName() === "cn" || n.getName() === "twMerge"),
        )
      ) {
        return true
      }
      continue
    }
    try {
      if (BARE_CN_IMPORT_RE.test(readFileSync(filePath, "utf8"))) return true
    } catch {
      // ignore unreadable files
    }
  }
  return false
}
