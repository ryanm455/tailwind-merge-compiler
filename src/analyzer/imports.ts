import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { ResolverFactory } from "oxc-resolver"
import { ts, type Project } from "ts-morph"
import { MERGE_FN_NAMES } from "./calls"
import { isNodeModulePath, resolveTsConfig, safeRealpath } from "../utils/paths"

const EXT_CANDIDATES = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", "", "/index.ts", "/index.tsx"]
const oxcResolverCache = new Map<string, ResolverFactory>()
const realDirCache = new Map<string, string>()

function getOxcResolver(tsConfigPath?: string): ResolverFactory {
  const key = tsConfigPath ?? ""
  let resolver = oxcResolverCache.get(key)
  if (!resolver) {
    resolver = new ResolverFactory({
      tsconfig: tsConfigPath ? { configFile: tsConfigPath, references: "auto" } : "auto",
      extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
      extensionAlias: {
        ".js": [".ts", ".tsx", ".js"],
        ".jsx": [".tsx", ".jsx"],
        ".mjs": [".mts", ".mjs"],
        ".cjs": [".cts", ".cjs"],
      },
      conditionNames: ["types", "import", "default"],
      symlinks: false,
    })
    oxcResolverCache.set(key, resolver)
  }
  return resolver
}

function preserveSymlinkedDirPrefix(configFile: string, resolved: string): string {
  const origDir = path.dirname(configFile)
  let realDir = realDirCache.get(origDir)
  if (realDir === undefined) {
    realDir = safeRealpath(origDir)
    realDirCache.set(origDir, realDir)
  }
  if (realDir !== origDir && resolved.startsWith(`${realDir}${path.sep}`)) {
    return origDir + resolved.slice(realDir.length)
  }
  return resolved
}

function moduleResolutionHost(currentDirectory: string): ts.ModuleResolutionHost {
  return {
    fileExists: (f) => existsSync(f),
    readFile: (f) => readFileSync(f, "utf8"),
    getCurrentDirectory: () => currentDirectory,
  }
}

const moduleResolutionCache = new Map<string, string | null>()

function resolveViaOptions(
  specifier: string,
  containingFile: string,
  options: ts.CompilerOptions,
  currentDirectory: string,
): string | null {
  const key = `${specifier}\u0000${containingFile}\u0000${options.configFilePath ?? ""}`
  const cached = moduleResolutionCache.get(key)
  if (cached !== undefined) return cached
  const host = moduleResolutionHost(currentDirectory)
  const result = ts.resolveModuleName(specifier, containingFile, options, host)
  const resolved = result?.resolvedModule?.resolvedFileName
  const out = resolved && !isNodeModulePath(resolved) ? resolved : null
  moduleResolutionCache.set(key, out)
  return out
}

const nearestTsConfigCache = new Map<string, string | null>()
const tsConfigOptionsCache = new Map<string, ts.CompilerOptions | null>()

/** Nearest `tsconfig.json` walking up from `dir`, honouring app config names first. */
function nearestTsConfig(dir: string): string | null {
  const cached = nearestTsConfigCache.get(dir)
  if (cached !== undefined) return cached
  let found: string | null = null
  for (let d = dir; ; d = path.dirname(d)) {
    found = resolveTsConfig(d) ?? null
    if (found) break
    const parent = path.dirname(d)
    if (parent === d) break
  }
  nearestTsConfigCache.set(dir, found)
  return found
}

/** Compiler options for a config file, parsed once (per config, not per dir). */
function tsConfigOptions(configFile: string): ts.CompilerOptions | null {
  const cached = tsConfigOptionsCache.get(configFile)
  if (cached !== undefined) return cached
  let options: ts.CompilerOptions | null = null
  try {
    const read = ts.readConfigFile(configFile, ts.sys.readFile)
    if (!read.error && read.config) {
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configFile))
      if (parsed.errors.length === 0) options = parsed.options
    }
  } catch {
    options = null
  }
  tsConfigOptionsCache.set(configFile, options)
  return options
}

/**
 * Resolve a module specifier (relative, package, or `@/` path alias) to an
 * absolute file path, using the tsconfig-loaded project when available and a
 * best-effort extension search otherwise. When the project's compiler options
 * cannot resolve the specifier, the nearest tsconfig governing the containing
 * file is tried so per-app path aliases (e.g. a Next.js `@/*`) still work.
 */
export function resolveModuleSpecifier(
  project: Project | undefined,
  specifier: string,
  containingFile: string,
): string | null {
  if (!specifier.startsWith("node:") && existsSync(containingFile)) {
    const projectConfig = project?.getCompilerOptions()?.configFilePath
    if (typeof projectConfig === "string" && projectConfig.length > 0 && existsSync(projectConfig)) {
      const resolved = getOxcResolver(projectConfig).resolveFileSync(containingFile, specifier).path
      if (resolved) return isNodeModulePath(resolved) ? null : preserveSymlinkedDirPrefix(projectConfig, resolved)
    }
    const nearest = nearestTsConfig(path.dirname(containingFile))
    if (nearest) {
      const resolved = getOxcResolver(nearest).resolveFileSync(containingFile, specifier).path
      if (resolved) return isNodeModulePath(resolved) ? null : preserveSymlinkedDirPrefix(nearest, resolved)
    }
  }

  if (project) {
    const options = project.getCompilerOptions()
    if (options && Object.keys(options).length > 0) {
      const resolved = resolveViaOptions(specifier, containingFile, options, process.cwd())
      if (resolved) return resolved
    }
  }

  const nearest = nearestTsConfig(path.dirname(containingFile))
  if (nearest) {
    const options = tsConfigOptions(nearest)
    if (options) {
      const resolved = resolveViaOptions(specifier, containingFile, options, path.dirname(nearest))
      if (resolved) return resolved
    }
  }

  if (!specifier.startsWith(".")) return null
  const base = path.resolve(path.dirname(containingFile), specifier)
  for (const candidate of EXT_CANDIDATES) {
    const file = base + candidate
    if (file.endsWith("/")) continue
    if (project?.getSourceFile(file) || existsSync(file)) return file
  }
  return null
}

type MergeModuleImport = { name: string; resolve: () => string | null }

/** Collect every cn/twMerge import with a resolvable specifier, resolved lazily. */
export function findMergeModuleImports(project: Project): MergeModuleImport[] {
  const out: MergeModuleImport[] = []
  for (const sf of project.getSourceFiles()) {
    const filePath = sf.getFilePath()
    for (const imp of sf.getImportDeclarations()) {
      const specifier = imp.getModuleSpecifierValue()
      const names = imp.getNamedImports().map((n) => n.getName())
      const defaultName = imp.getDefaultImport()?.getText()
      if (defaultName) names.push(defaultName)
      for (const name of names) {
        if (!MERGE_FN_NAMES.has(name)) continue
        out.push({
          name,
          resolve: () => resolveModuleSpecifier(project, specifier, filePath),
        })
      }
    }
    for (const exp of sf.getExportDeclarations()) {
      const specifier = exp.getModuleSpecifierValue()
      if (!specifier || exp.isTypeOnly()) continue
      for (const named of exp.getNamedExports()) {
        if (named.isTypeOnly()) continue
        const name = named.getName()
        if (!MERGE_FN_NAMES.has(name)) continue
        out.push({
          name,
          resolve: () => resolveModuleSpecifier(project, specifier, filePath),
        })
      }
    }
  }
  return out
}

/**
 * Find the module that exports the merge function referenced across the
 * codebase. Prefers an import named `cn` (the wrapper), then `twMerge`.
 */
export function findCnModule(project: Project): string | null {
  const imports = findMergeModuleImports(project)
  for (const name of ["cn", "twMerge"]) {
    for (const entry of imports) {
      if (entry.name !== name) continue
      const resolved = entry.resolve()
      if (resolved) return resolved
    }
  }
  return null
}
