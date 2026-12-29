import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"

export function sha1(content: string): string {
  return createHash("sha1").update(content).digest("hex")
}

export async function hashFile(file: string): Promise<string> {
  return sha1(await readFile(file, "utf8"))
}

/**
 * Cache key material: the tailwind-merge version plus a content hash of the
 * resolved cn module. Either changing changes what `cn` produces.
 */
export function buildCacheKey(twMergeVersion: string | null, cnModuleHash: string | null): string {
  return sha1(`${twMergeVersion ?? "unknown"}:${cnModuleHash ?? "unknown"}`)
}