import type { TransformOptions } from "../../index"
import { getCompilerSession } from "../../session"

export type NextLoaderOptions = TransformOptions & {
  /** Path to the module exporting the merge function, relative to `root`. Optional (auto-discovered). */
  cnModule?: string
  /** Named merge-function export. Defaults to `cn`. */
  exportName?: string
  /** Application root used to resolve relative paths. Defaults to the loader's cwd. */
  root?: string
  spans?: string[]
  routeGlobs?: string[]
  entryGlobs?: string[]
  /** Defaults to `true` when `NODE_ENV === "production"`. */
  wholeProgram?: boolean
  /** Rewrite the `cn` module with the trimmed resolver when validated. Defaults to `true`. */
  replaceCnModule?: boolean
  /** Prune singleton equivalence groups that have no cross-group claims. Defaults to `false`. */
  pruneSingletons?: boolean
  cache?: boolean
  cacheDir?: string
}

type LoaderContext = {
  resourcePath: string
  async(): (error: Error | null, code?: string, map?: unknown) => void
  cacheable?(): void
  getOptions(): NextLoaderOptions
}

/**
 * Webpack-compatible loader for Next.js Turbopack rules, reusing a single
 * whole-program compiler session per unique configuration.
 */
export default function tailwindMergeCompilerLoader(this: LoaderContext, source: string | Buffer): void {
  this.cacheable?.()
  const callback = this.async()
  const options = this.getOptions()

  getCompilerSession({
    ...options,
    root: options.root ?? process.cwd(),
    exportName: options.exportName ?? "cn",
  })
    .then((session) => {
      const code = source.toString()
      const result = session.transform(code, this.resourcePath)
      callback(null, result ? result.code : code, result?.map)
    })
    .catch((error: unknown) => callback(error instanceof Error ? error : new Error(String(error))))
}
