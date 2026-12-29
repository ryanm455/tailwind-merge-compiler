import { existsSync, realpathSync } from "node:fs"
import path from "node:path"

const TSCONFIG_CANDIDATES = ["tsconfig.app.json", "tsconfig.json", "tsconfig.build.json"] as const

/** Resolve symlinks to a canonical path, falling back to `path.resolve` if the path does not exist. */
export function safeRealpath(p: string, cache?: Map<string, string>): string {
  const cached = cache?.get(p)
  if (cached !== undefined) return cached
  let resolved: string
  try {
    resolved = realpathSync(p)
  } catch {
    resolved = path.resolve(p)
  }
  cache?.set(p, resolved)
  return resolved
}

/** Compare two file paths with normalized POSIX separators. */
export function samePath(a: string, b: string): boolean {
  return a.replace(/[\\/]+/g, "/") === b.replace(/[\\/]+/g, "/")
}

/** Return true when a path resides inside a `node_modules` directory. */
export function isNodeModulePath(p: string): boolean {
  return p.includes(`${path.sep}node_modules${path.sep}`)
}

/** Locate the governing tsconfig file under `root` (or validate an explicit path). */
export function resolveTsConfig(root: string, explicit?: string): string | undefined {
  if (explicit) {
    const resolved = path.resolve(explicit)
    return existsSync(resolved) ? resolved : undefined
  }
  for (const name of TSCONFIG_CANDIDATES) {
    const candidate = path.join(root, name)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}
