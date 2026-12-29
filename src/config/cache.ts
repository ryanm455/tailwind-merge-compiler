import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { LearnedGroups } from "../resolver/generate"

const CACHE_VERSION = 1

type CachedGroupsPayload = {
  version: number
  cnHash: string
  tokensHash: string
  groups: string[][]
  crossClaims: Record<string, number[]>
}

/** Default disk cache directory under the project's `node_modules/.cache`. */
export const defaultCacheDir = (root: string): string =>
  path.join(root, "node_modules", ".cache", "tailwind-merge-compiler")

/** SHA-256 hex digest over the sorted unique token vocabulary. */
export const computeTokensHash = (tokens: readonly string[]): string =>
  createHash("sha256").update([...new Set(tokens)].sort().join("\0")).digest("hex")

const safeSeg = (h: string): string => h.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16)
const cacheFilePath = (dir: string, cnHash: string, tokensHash: string): string =>
  path.join(dir, `v${CACHE_VERSION}-${safeSeg(cnHash)}-${safeSeg(tokensHash)}.json`)
const isValidIdx = (n: unknown, max: number): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 0 && n < max

function isValidLearnedGroups(groups: unknown, crossClaims: unknown): crossClaims is Record<string, number[]> {
  if (
    !Array.isArray(groups) ||
    !groups.every((g) => Array.isArray(g) && g.every((t) => typeof t === "string")) ||
    typeof crossClaims !== "object" || crossClaims === null || Array.isArray(crossClaims)
  ) return false
  const count = groups.length
  return Object.entries(crossClaims).every(
    ([k, v]) => isValidIdx(Number(k), count) && Array.isArray(v) && v.every((t) => isValidIdx(t, count)),
  )
}

/** Read cached group claims; returns `null` on miss, mismatch, corruption, or I/O error. */
export function readCachedGroups(cacheDir: string, cnHash: string, tokensHash: string): LearnedGroups | null {
  try {
    const parsed = JSON.parse(readFileSync(cacheFilePath(cacheDir, cnHash, tokensHash), "utf8")) as Partial<CachedGroupsPayload> | null
    if (
      !parsed || typeof parsed !== "object" || parsed.version !== CACHE_VERSION ||
      parsed.cnHash !== cnHash || parsed.tokensHash !== tokensHash ||
      !isValidLearnedGroups(parsed.groups, parsed.crossClaims)
    ) return null
    const crossClaims: Record<number, number[]> = {}
    for (const [k, v] of Object.entries(parsed.crossClaims)) crossClaims[Number(k)] = v
    return { groups: parsed.groups as string[][], crossClaims }
  } catch {
    return null
  }
}

/** Atomically persist learned group claims, swallowing I/O errors so cache failures never abort builds. */
export function writeCachedGroups(cacheDir: string, cnHash: string, tokensHash: string, learned: LearnedGroups): void {
  const file = cacheFilePath(cacheDir, cnHash, tokensHash)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    mkdirSync(cacheDir, { recursive: true })
    const payload: CachedGroupsPayload = {
      version: CACHE_VERSION, cnHash, tokensHash, groups: learned.groups, crossClaims: learned.crossClaims,
    }
    writeFileSync(tmp, JSON.stringify(payload), "utf8")
    renameSync(tmp, file)
  } catch {
    try { unlinkSync(tmp) } catch { /* ignore */ }
  }
}
