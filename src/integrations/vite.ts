import type { Logger, Plugin } from "vite"
import type { CnFn } from "../config/loadCn"
import type { TransformOptions } from "../index"
import { getCompilerSession, type CompilerSession, type ResolverSummary } from "../session"

export type TailwindMergeCompilerPluginOptions = TransformOptions & {
  cn?: CnFn
  cnModule?: string
  exportName?: string
  spans?: string[]
  routeGlobs?: string[]
  entryGlobs?: string[]
  /** Defaults to `true` during `vite build` and `false` during `vite dev`. */
  wholeProgram?: boolean
  /** Replace `tailwind-merge` in the `cn` module with the validated trimmed resolver. Defaults to `true`. */
  replaceCnModule?: boolean
  /** Prune singleton equivalence groups that have no cross-group claims. Defaults to `false`. */
  pruneSingletons?: boolean
  cache?: boolean
  cacheDir?: string
  include?: (filePath: string) => boolean
}

function formatBuildSummary(folded: number, total: number, resolverSummary: ResolverSummary | null): string {
  const resolverPart = resolverSummary?.replaced
    ? `replaced tailwind-merge (${resolverSummary.tokens} tokens -> ${resolverSummary.groups} groups)`
    : resolverSummary?.reason
      ? `kept tailwind-merge (${resolverSummary.reason})`
      : "kept tailwind-merge"
  return `[tailwind-merge-compiler] folded ${folded}/${total} calls, ${resolverPart}`
}

/**
 * Compile `cn()`/`twMerge()` calls during Vite's transform phase, sharing a
 * single whole-program analysis across environments via `getCompilerSession`.
 */
export function tailwindMergeCompiler(
  options: TailwindMergeCompilerPluginOptions = {},
): Plugin {
  const { include, ...sessionOptions } = options
  let session: CompilerSession | undefined
  let logger: Logger | undefined
  let isBuild = false
  let folded = 0
  let total = 0
  let logged = false

  return {
    name: "tailwind-merge-compiler",
    enforce: "pre",
    async configResolved(config) {
      logger = config.logger
      isBuild = config.command === "build"
      session = await getCompilerSession({
        ...sessionOptions,
        root: config.root,
        wholeProgram: options.wholeProgram ?? isBuild,
      })
    },
    buildStart() {
      folded = 0
      total = 0
      logged = false
    },
    transform(source, id) {
      if (id.includes("\0")) return null
      if (include && include(id.split(/[?#]/, 1)[0]) === false) return null
      if (!session) {
        throw new Error("tailwind-merge-compiler was used before Vite finished resolving config")
      }
      return session.transform(
        source,
        id,
        isBuild
          ? (stats) => {
              folded += stats.folded
              total += stats.total
            }
          : undefined,
      )
    },
    buildEnd(error) {
      if (error || logged || !isBuild || !session?.wholeProgram) return
      logged = true
      const message = formatBuildSummary(folded, total, session.resolverSummary)
      if (logger) logger.info(message)
      else console.log(message)
    },
  }
}
