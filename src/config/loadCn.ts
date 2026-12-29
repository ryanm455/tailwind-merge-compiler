import { createJiti } from "jiti"
import { hashFile } from "./hash"

export type CnFn = (...args: any[]) => string

export type LoadedCn = {
  fn: CnFn
  modulePath: string
  hash: string
}

/**
 * Phase 0 — import the project's real `cn` and expose it as the fold evaluator.
 *
 * The project's prefix, plugins, and `extendTailwindMerge` config are baked
 * into the imported function, so nothing needs to be resolved or re-derived.
 */
export async function loadCn(
  modulePath: string,
  exportName = "cn",
  tsConfigFilePath?: string,
): Promise<LoadedCn> {
  const options = {
    interopDefault: true,
    ...(tsConfigFilePath ? { tsconfigPaths: tsConfigFilePath } : {}),
  }
  let mod: Record<string, unknown>
  try {
    mod = await createJiti(modulePath, options).import<Record<string, unknown>>(modulePath)
  } catch {
    // A tsconfig with unresolvable `extends` (e.g. a workspace package with no
    // node_modules installed) makes tsconfigPaths fail outright. Retry without
    // it — bare specifiers still resolve through normal node resolution.
    mod = await createJiti(modulePath, { interopDefault: true }).import<Record<string, unknown>>(modulePath)
  }
  const fn = (typeof mod[exportName] === "function" ? mod[exportName] : mod.default) as unknown
  if (typeof fn !== "function") {
    throw new Error(`No callable "${exportName}" export in ${modulePath}`)
  }
  return { fn: fn as CnFn, modulePath, hash: await hashFile(modulePath) }
}
