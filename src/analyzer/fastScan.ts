import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { parseSync, Visitor } from "oxc-parser"
import { ResolverFactory } from "oxc-resolver"
import { DEFAULT_ENTRY_GLOBS, isTestFile, toGlobMatcher } from "./reachability"
import { isMergePackage, MERGE_EXPORT_NAMES, MERGE_FACTORY_NAMES } from "./packages"
import { isNodeModulePath, resolveTsConfig, safeRealpath } from "../utils/paths"

const SOURCE_EXT_RE = /\.[cm]?[jt]sx?$/
const DTS_EXT_RE = /\.d\.[cm]?ts$/
const REQUIRE_HINT_RE = /\brequire\s*\(/
const PREFERRED_CN_FILE_RE = /(?:^|\/)(?:cn|utils|classnames|clsx|tw)\.[cm]?[jt]sx?$/

const SKIP_DIRS = new Set([
  "node_modules", "dist", ".next", ".turbo", ".tanstack", ".vinext",
  ".wrangler", ".git", ".output", "build", "coverage",
])

const VITE_ENTRY_GLOBS = [
  "src/main.{ts,tsx,js,jsx}",
  "src/index.{ts,tsx,js,jsx}",
  "**/src/main.{ts,tsx,js,jsx}",
  "**/src/index.{ts,tsx,js,jsx}",
]

export type WorkspaceDiscovery = {
  tsConfigFilePath: string | undefined
  cnModule: string | null
  exportName: string
  /** Extra workspace package src directories reachable from `root` (e.g. packages/ui/src). */
  spans: string[]
  /** Reachable source file paths discovered via fast oxc graph walk (excluding node_modules & tests). */
  reachableFiles: string[]
}

export type DiscoverWorkspaceOptions = {
  tsConfigFilePath?: string
  cnModule?: string
  exportName?: string
  entryGlobs?: string[]
}

type ModuleInspection = {
  runtimeSpecifiers: string[]
  importsTailwindMerge: boolean
  exportedValueNames: Set<string>
  exportsTwMergeWrapper: boolean
}

function readStaticString(node: unknown): string | null {
  if (!node || typeof node !== "object") return null
  const n = node as {
    type?: string
    value?: unknown
    expressions?: unknown[]
    quasis?: Array<{ value?: { cooked?: string | null } }>
  }
  if (n.type === "Literal" && typeof n.value === "string") return n.value
  if (
    n.type === "TemplateLiteral" &&
    n.expressions?.length === 0 &&
    n.quasis?.length === 1 &&
    typeof n.quasis[0]?.value?.cooked === "string"
  ) {
    return n.quasis[0].value.cooked
  }
  return null
}

function addUnique(out: string[], seen: Set<string>, value: string): void {
  if (!seen.has(value)) {
    seen.add(value)
    out.push(value)
  }
}

function collectDynamicAndRequireSpecifiers(
  program: Parameters<Visitor["visit"]>[0],
  out: string[],
  seen: Set<string>,
): void {
  new Visitor({
    ImportExpression(node) {
      const val = readStaticString(node.source)
      if (val !== null) addUnique(out, seen, val)
    },
    CallExpression(node) {
      if (node.callee.type === "Identifier" && node.callee.name === "require" && node.arguments.length > 0) {
        const val = readStaticString(node.arguments[0])
        if (val !== null) addUnique(out, seen, val)
      }
    },
    TSImportEqualsDeclaration(node) {
      if (node.moduleReference.type === "TSExternalModuleReference") {
        const val = readStaticString(node.moduleReference.expression)
        if (val !== null) addUnique(out, seen, val)
      }
    },
  }).visit(program)
}

function isMergeBindingName(name: string | null | undefined): boolean {
  return typeof name === "string" && (MERGE_EXPORT_NAMES.has(name) || MERGE_FACTORY_NAMES.has(name))
}

/**
 * Parse `source` with `oxc-parser` and extract all unique module specifiers:
 * static imports, re-exports, `import x = require(...)`, dynamic `import(...)`, and `require(...)`.
 */
export function extractSpecifiersFast(source: string, filePath: string): string[] {
  const parsed = parseSync(filePath, source, { sourceType: "unambiguous" })
  const specifiers: string[] = []
  const seen = new Set<string>()

  for (const imp of parsed.module.staticImports) {
    addUnique(specifiers, seen, imp.moduleRequest.value)
  }
  for (const exp of parsed.module.staticExports) {
    for (const entry of exp.entries) {
      if (entry.moduleRequest?.value) addUnique(specifiers, seen, entry.moduleRequest.value)
    }
  }
  if (parsed.module.dynamicImports.length > 0 || REQUIRE_HINT_RE.test(source)) {
    collectDynamicAndRequireSpecifiers(parsed.program, specifiers, seen)
  }
  return specifiers
}

function inspectModuleFast(source: string, filePath: string): ModuleInspection {
  const parsed = parseSync(filePath, source, { sourceType: "unambiguous" })
  const runtimeSpecifiers: string[] = []
  const seen = new Set<string>()
  const exportedValueNames = new Set<string>()
  let importsTailwindMerge = false
  let importsTwMergeBinding = false

  for (const imp of parsed.module.staticImports) {
    if (imp.entries.length > 0 && imp.entries.every((e) => e.isType)) continue
    const spec = imp.moduleRequest.value
    addUnique(runtimeSpecifiers, seen, spec)
    if (!isMergePackage(spec)) continue
    for (const entry of imp.entries) {
      if (entry.isType || (spec === "cn" && entry.importName.name === "clsx")) continue
      importsTailwindMerge = true
      if (
        isMergeBindingName(entry.importName.name) ||
        entry.importName.kind === "NamespaceObject" ||
        entry.importName.kind === "Default"
      ) {
        importsTwMergeBinding = true
      }
    }
  }

  for (const exp of parsed.module.staticExports) {
    for (const entry of exp.entries) {
      if (entry.isType) continue
      const spec = entry.moduleRequest?.value
      if (spec) {
        addUnique(runtimeSpecifiers, seen, spec)
        if (isMergePackage(spec) && !(spec === "cn" && entry.importName.name === "clsx")) {
          importsTailwindMerge = true
          if (isMergeBindingName(entry.importName.name)) importsTwMergeBinding = true
        }
      }
      if (entry.exportName.name) exportedValueNames.add(entry.exportName.name)
    }
  }

  if (parsed.module.dynamicImports.length > 0 || REQUIRE_HINT_RE.test(source)) {
    collectDynamicAndRequireSpecifiers(parsed.program, runtimeSpecifiers, seen)
  }
  return {
    runtimeSpecifiers,
    importsTailwindMerge,
    exportedValueNames,
    exportsTwMergeWrapper: importsTwMergeBinding && exportedValueNames.size > 0,
  }
}

/** Create a cached `oxc-resolver` instance configured for TS/ESM/monorepo symlink resolution. */
export function createFastResolver(tsConfigPath?: string): ResolverFactory {
  return new ResolverFactory({
    tsconfig: tsConfigPath ? { configFile: tsConfigPath, references: "auto" } : "auto",
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    extensionAlias: {
      ".js": [".ts", ".tsx", ".js"],
      ".jsx": [".tsx", ".jsx"],
      ".mjs": [".mts", ".mjs"],
      ".cjs": [".cts", ".cjs"],
    },
    conditionNames: ["types", "import", "default"],
    symlinks: true,
  })
}

function isWithinDir(filePath: string, dir: string): boolean {
  const rel = path.relative(dir, filePath)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

function collectSourceFiles(root: string): string[] {
  const files: string[] = []
  const stack: string[] = [root]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(fullPath)
      } else if (
        entry.isFile() &&
        SOURCE_EXT_RE.test(entry.name) &&
        !DTS_EXT_RE.test(entry.name) &&
        !isTestFile(fullPath)
      ) {
        files.push(fullPath)
      }
    }
  }
  return files
}

function deriveSpanDir(filePath: string, realRoot: string): string | null {
  for (let dir = path.dirname(filePath); ; ) {
    if (existsSync(path.join(dir, "package.json"))) {
      const srcDir = path.join(dir, "src")
      const candidate = existsSync(srcDir) && isWithinDir(filePath, srcDir) ? srcDir : dir
      return isWithinDir(realRoot, candidate) ? null : candidate
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const srcIdx = filePath.replace(/\\/g, "/").indexOf("/src/")
  if (srcIdx !== -1) {
    const candidate = filePath.slice(0, srcIdx + 4)
    if (!isWithinDir(realRoot, candidate)) return candidate
  }
  const fallback = path.dirname(filePath)
  return isWithinDir(realRoot, fallback) ? null : fallback
}

function collapseSpans(candidates: Iterable<string>): string[] {
  const result: string[] = []
  for (const dir of [...new Set(candidates)].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
    if (!result.some((existing) => isWithinDir(dir, existing))) result.push(dir)
  }
  return result.sort((a, b) => a.localeCompare(b))
}

function pickCnModule(
  candidates: Array<{ file: string; directExport: boolean }>,
  realRoot: string,
): string | null {
  if (candidates.length === 0) return null
  const score = (c: { file: string; directExport: boolean }): number => {
    const norm = c.file.replace(/\\/g, "/")
    return (
      (c.directExport ? 100 : 0) +
      (PREFERRED_CN_FILE_RE.test(norm) ? 20 : /\/(?:utils|cn)\b/.test(norm) ? 10 : 0) +
      (isWithinDir(c.file, realRoot) ? 1 : 0)
    )
  }
  candidates.sort((a, b) => score(b) - score(a) || a.file.length - b.file.length || a.file.localeCompare(b.file))
  return candidates[0].file
}

/**
 * Fast zero-config workspace discovery using `oxc-parser` and `oxc-resolver`.
 * Walks the reachable module graph from entry files under `root`, following
 * workspace symlinks while skipping `node_modules` and test files.
 */
export function discoverWorkspaceContext(
  root: string,
  options: DiscoverWorkspaceOptions = {},
): WorkspaceDiscovery {
  const absRoot = path.resolve(root)
  const realRoot = safeRealpath(absRoot)
  const realRootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`
  const exportName = options.exportName ?? "cn"
  const tsConfigFilePath =
    resolveTsConfig(realRoot, options.tsConfigFilePath) ??
    resolveTsConfig(absRoot, options.tsConfigFilePath)

  const primaryResolver = createFastResolver(tsConfigFilePath)
  let autoResolver: ResolverFactory | undefined
  const getAutoResolver = () => (autoResolver ??= tsConfigFilePath ? createFastResolver() : primaryResolver)

  const allSourceFiles = collectSourceFiles(realRoot)
  const matchers = (options.entryGlobs ?? [...DEFAULT_ENTRY_GLOBS, ...VITE_ENTRY_GLOBS]).map(toGlobMatcher)
  const entryFiles = allSourceFiles.filter((fp) => {
    const rel = path.relative(realRoot, fp).replace(/\\/g, "/")
    return matchers.some((m) => m(rel))
  })

  const visited = new Set<string>()
  const queue: string[] = []
  for (const seed of entryFiles.length > 0 ? entryFiles : allSourceFiles) {
    const real = safeRealpath(seed)
    if (!visited.has(real)) {
      visited.add(real)
      queue.push(real)
    }
  }

  const cnCandidates: Array<{ file: string; directExport: boolean }> = []
  const externalFiles: string[] = []
  const explicitCnModule = options.cnModule ? path.resolve(options.cnModule) : null
  const resolveCache = new Map<string, string | null>()

  for (let i = 0; i < queue.length; i++) {
    const currentFile = queue[i]
    let source: string
    try {
      source = readFileSync(currentFile, "utf8")
    } catch {
      continue
    }

    const outsideRoot = currentFile !== realRoot && !currentFile.startsWith(realRootPrefix)
    if (outsideRoot) externalFiles.push(currentFile)

    const inspection = inspectModuleFast(source, currentFile)
    if (!explicitCnModule && inspection.importsTailwindMerge) {
      const directExport = inspection.exportedValueNames.has(exportName)
      if (directExport || inspection.exportsTwMergeWrapper) {
        cnCandidates.push({ file: currentFile, directExport })
      }
    }

    const currentDir = path.dirname(currentFile)
    for (const spec of inspection.runtimeSpecifiers) {
      if (spec.startsWith("node:")) continue
      const cacheKey = `${currentDir}\u0000${spec}`
      let target = resolveCache.get(cacheKey)
      if (target === undefined) {
        let resolved = primaryResolver.resolveFileSync(currentFile, spec).path
        if (!resolved && outsideRoot && tsConfigFilePath) {
          resolved = getAutoResolver().resolveFileSync(currentFile, spec).path
        }
        target =
          !resolved ||
          isNodeModulePath(resolved) ||
          !SOURCE_EXT_RE.test(resolved) ||
          DTS_EXT_RE.test(resolved) ||
          isTestFile(resolved)
            ? null
            : resolved // oxc-resolver runs with `symlinks: true`, so already canonical
        resolveCache.set(cacheKey, target)
      }
      if (target && !visited.has(target)) {
        visited.add(target)
        queue.push(target)
      }
    }
  }

  const spanSet = new Set<string>()
  const spanDirCache = new Map<string, string | null>()
  for (const extFile of externalFiles) {
    const extDir = path.dirname(extFile)
    let span = spanDirCache.get(extDir)
    if (span === undefined) {
      span = deriveSpanDir(extFile, realRoot)
      spanDirCache.set(extDir, span)
    }
    if (span) spanSet.add(span)
  }

  return {
    tsConfigFilePath,
    cnModule: explicitCnModule ?? pickCnModule(cnCandidates, realRoot),
    exportName,
    spans: collapseSpans(spanSet),
    reachableFiles: queue.sort((a, b) => a.localeCompare(b)),
  }
}
