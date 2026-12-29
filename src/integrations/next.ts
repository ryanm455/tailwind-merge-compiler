import type { NextLoaderOptions } from "./next/loader"

const RULE = "*.{ts,tsx,js,jsx}"
const DEFAULT_LOADER = "tailwind-merge-compiler/next/loader"

type TurbopackRule = {
  loaders?: unknown[]
  [key: string]: unknown
}

export type NextConfigLike = {
  turbopack?: {
    rules?: Record<string, TurbopackRule | TurbopackRule[]>
    [key: string]: unknown
  }
  [key: string]: unknown
}

export type TailwindMergeCompilerNextOptions = NextLoaderOptions & {
  /** Override this when consuming the integration without package subpath exports. */
  loader?: string
}

export type NextConfigWithTailwindMergeCompiler<T extends NextConfigLike> = Omit<T, "turbopack"> & {
  turbopack: NonNullable<NextConfigLike["turbopack"]>
}

/**
 * Add a Turbopack source rule that invokes the compiler's Webpack-compatible
 * loader. The loader runs only on project source files — the `not: "foreign"`
 * condition excludes node_modules and Next internals — and only for
 * TypeScript/JavaScript. Generated loader options are serializable for
 * Turbopack.
 */
export function withTailwindMergeCompiler<T extends NextConfigLike>(
  nextConfig: T,
  { loader = DEFAULT_LOADER, ...options }: TailwindMergeCompilerNextOptions = {},
): NextConfigWithTailwindMergeCompiler<T> {
  const compilerLoader = { loader, options }
  const compilerRule: TurbopackRule = {
    condition: { not: "foreign" },
    loaders: [compilerLoader],
  }
  const turbopack = nextConfig.turbopack ?? {}
  const rules = turbopack.rules ?? {}
  const existing = rules[RULE]

  const rule = Array.isArray(existing)
    ? [...existing, compilerRule]
    : existing
      ? { ...existing, loaders: [...(existing?.loaders ?? []), compilerLoader] }
      : compilerRule

  return {
    ...nextConfig,
    turbopack: {
      ...turbopack,
      rules: { ...rules, [RULE]: rule },
    },
  } as NextConfigWithTailwindMergeCompiler<T>
}
