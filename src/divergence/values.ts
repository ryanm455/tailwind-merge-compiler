import type { CnFn } from "../config/loadCn"

/**
 * A statically-evaluated value. Anything the evaluator cannot prove static is
 * `unknown`, and an `unknown` anywhere in a cn() argument makes the whole call
 * dynamic (deferred to the real cn at runtime — exactly like the main tool).
 */
export type Value =
  | { kind: "string"; value: string }
  | { kind: "number"; value: number }
  | { kind: "bool"; value: boolean }
  | { kind: "null" }
  | { kind: "undefined" }
  | { kind: "array"; items: Value[] }
  | { kind: "object"; entries: Map<string, Value> }
  | { kind: "cva"; apply: (opts: Record<string, string>) => string }
  | { kind: "unknown" }

export const UNKNOWN: Value = { kind: "unknown" }

export function isStatic(v: Value): boolean {
  return v.kind !== "unknown"
}

/** True when the value can be fed to the real cn/clsx oracle as-is. */
export function isRepresentable(v: Value): boolean {
  return v.kind !== "unknown" && v.kind !== "cva"
}

/** Convert a static value to the plain JS value the real cn/clsx expects. */
export function toJs(v: Value): unknown | undefined {
  switch (v.kind) {
    case "string":
      return v.value
    case "number":
      return v.value
    case "bool":
      return v.value
    case "null":
      return null
    case "undefined":
      return undefined
    case "array": {
      const items: unknown[] = []
      for (const item of v.items) {
        const js = toJs(item)
        if (js === undefined) continue
        items.push(js)
      }
      return items
    }
    case "object": {
      const out: Record<string, unknown> = {}
      for (const [key, val] of v.entries) {
        const js = toJs(val)
        if (js === undefined) continue
        out[key] = js
      }
      return out
    }
    case "cva":
      return undefined
    case "unknown":
      return undefined
  }
}

/** Join args exactly the way clsx would, or null when anything is dynamic. */
export function clsxRaw(v: Value): string | null {
  const parts: string[] = []
  if (!flattenClsx(v, parts)) return null
  return parts.join(" ")
}

function flattenClsx(v: Value, parts: string[]): boolean {
  switch (v.kind) {
    case "string":
      if (v.value) parts.push(v.value)
      return true
    case "number":
      if (v.value) parts.push(String(v.value))
      return true
    case "array":
      for (const item of v.items) {
        if (!flattenClsx(item, parts)) return false
      }
      return true
    case "object":
      for (const [key, val] of v.entries) {
        if (isTruthy(val)) parts.push(key)
      }
      return true
    case "bool":
    case "null":
    case "undefined":
      // clsx ignores these entirely — they contribute nothing but are not
      // dynamic, so the fold can still happen.
      return true
    case "cva":
    case "unknown":
      return false
  }
}

export function isTruthy(v: Value): boolean {
  switch (v.kind) {
    case "string":
      return v.value.length > 0
    case "number":
      return v.value !== 0
    case "bool":
      return v.value
    case "null":
    case "undefined":
      return false
    case "array":
      return v.items.length > 0
    case "object":
      return v.entries.size > 0
    case "cva":
    case "unknown":
      return false
  }
}

export function tokenize(classes: string): string[] {
  return classes.split(/\s+/).filter(Boolean)
}

/**
 * Dropped = raw tokens that vanish after merging. winners[i] is the kept class
 * that displaced dropped[i] — the surviving class in the same conflict group.
 *
 * We find it by asking the real cn directly: twMerge's output never invents a
 * token absent from the input, so the displaced class of `p-4` inside
 * `merge("p-4 rounded-md p-8")` must be a kept token `k` where merge("p-4 k")
 * drops `p-4`. Groups are independent, so the first kept token that beats `d`
 * is the winner. Falls back to "" when nothing beats it (unknown group).
 */
export function diffClasses(raw: string, merged: string, merge: CnFn): { dropped: string[]; winners: string[] } {
  const mergedSet = new Set(tokenize(merged))
  const rawTokens = tokenize(raw)
  const dropped = [...new Set(rawTokens)].filter((t) => !mergedSet.has(t))
  const kept = tokenize(merged)
  const winners = dropped.map((t) => kept.find((k) => merge(`${t} ${k}`) === k) ?? "")
  return { dropped, winners }
}
