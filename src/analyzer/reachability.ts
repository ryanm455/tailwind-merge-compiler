import path from "node:path"
import type { Project, SourceFile } from "ts-morph"
import { extractSpecifiersFast } from "./fastScan"
import { resolveModuleSpecifier } from "./imports"

export const DEFAULT_ENTRY_GLOBS = [
  "**/app/**/{page,layout,template,route,loading,error,not-found,global-error,default}.{ts,tsx,js,jsx}",
  "**/src/app/**/{page,layout,template,route,loading,error,not-found,global-error,default}.{ts,tsx,js,jsx}",
  "**/pages/**/*.{ts,tsx,js,jsx}",
  "**/src/pages/**/*.{ts,tsx,js,jsx}",
  "**/routes/**/*.{ts,tsx,js,jsx}",
  "**/src/routes/**/*.{ts,tsx,js,jsx}",
  "**/middleware.{ts,js}",
  "**/src/middleware.{ts,js}",
  "**/instrumentation.{ts,js}",
  "**/src/instrumentation.{ts,js}",
]

/** Exclude test files (*.test.*, *.spec.*, test/**, tests/**, __tests__/**) from entry points. */
export function isTestFile(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/")
  if (norm.includes("/fixtures/")) return false
  return /\.(?:test|spec)\.[a-zA-Z0-9]+$/.test(norm) || /(?:^|\/)(?:__tests__|tests|test)\//.test(norm)
}

/** Small glob matcher supporting `*`, `**` (slash-aware) and `{a,b}` braces. */
export function toGlobMatcher(glob: string): (path: string) => boolean {
  const STAR = "\uE000"
  const pattern = glob
    .replace(/^\.\//, "")
    .split("/")
    .map((seg) => seg.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
    .join("/")
    .replace(/\\\{([^{}]*)\\\}/g, (_, alts) => `(?:${alts.split(",").join("|")})`)
    .replace(/\*\*|\*/g, STAR)
    .replace(new RegExp(`${STAR}/`, "g"), "(?:[^/]+/)*")
    .replace(new RegExp(STAR, "g"), "[^/]*")
  const regex = new RegExp(`^${pattern}$`)
  return (p: string) => regex.test(p.replace(/\\/g, "/").replace(/^\//, ""))
}

/** Extract all imported module specifiers (static, re-export, import-equals, dynamic import, require). */
export function extractModuleSpecifiers(sf: SourceFile): string[] {
  return extractSpecifiersFast(sf.getFullText(), sf.getFilePath())
}

/** Find entry source files in the project matching entry globs (excluding tests). */
export function findEntryFiles(
  project: Project,
  entryGlobs: string[] = DEFAULT_ENTRY_GLOBS,
): string[] {
  const matchers = entryGlobs.map(toGlobMatcher)
  const entries: string[] = []
  for (const sf of project.getSourceFiles()) {
    const filePath = sf.getFilePath()
    if (!isTestFile(filePath) && matchers.some((m) => m(filePath))) entries.push(filePath)
  }
  return entries
}

/** Compute the transitively reachable module set from entry points. */
export function computeReachableFiles(
  project: Project,
  entryFiles: Iterable<string>,
): Set<string> {
  const reachable = new Set<string>()
  const queue: string[] = []
  for (const file of entryFiles) {
    const normalized = path.resolve(file)
    if (!reachable.has(normalized)) {
      reachable.add(normalized)
      queue.push(normalized)
    }
  }

  for (let i = 0; i < queue.length; i++) {
    const currentPath = queue[i]
    const sf = project.getSourceFile(currentPath)
    if (!sf) continue
    for (const spec of extractModuleSpecifiers(sf)) {
      const resolved = resolveModuleSpecifier(project, spec, currentPath)
      if (!resolved) continue
      const normalized = path.resolve(resolved)
      if (reachable.has(normalized)) continue
      if (project.getSourceFile(normalized) ?? project.addSourceFileAtPathIfExists(normalized)) {
        reachable.add(normalized)
        queue.push(normalized)
      }
    }
  }
  return reachable
}
