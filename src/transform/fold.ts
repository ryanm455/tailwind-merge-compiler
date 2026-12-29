import MagicString from "magic-string"
import type { MergeCall } from "../analyzer/ir"
import type { CnFn } from "../config/loadCn"
import type { CompilePlan } from "./plan"

const MagicStringCtor = (
  typeof MagicString === "function"
    ? MagicString
    : (MagicString as unknown as { default: typeof MagicString }).default
) as typeof MagicString

/**
 * Replace static merge calls with merged literals and planned dynamic calls
 * with their compiled output, returning rewritten source and lookup-table consts.
 */
export function foldCalls(
  source: string,
  calls: MergeCall[],
  cn: CnFn,
  plans?: ReadonlyMap<number, CompilePlan>,
): { s: MagicString; prepend: string } {
  const s = new MagicStringCtor(source)
  const tables = new Map<string, Record<string, string>>()

  for (const call of calls) {
    if (call.staticArgs !== null) {
      s.overwrite(call.start, call.end, JSON.stringify(cn(...call.staticArgs)))
      continue
    }
    const plan = plans?.get(call.start)
    if (!plan) continue
    switch (plan.type) {
      case "keep":
        if (plan.rewritten) s.overwrite(call.start, call.end, plan.rewritten)
        break
      case "literal":
        s.overwrite(call.start, call.end, JSON.stringify(plan.value))
        break
      case "passthrough":
        s.overwrite(call.start, call.end, plan.name)
        break
      case "join":
      case "conditional":
        s.overwrite(call.start, call.end, plan.text)
        break
      case "table":
        tables.set(plan.id, plan.table)
        s.overwrite(
          call.start,
          call.end,
          `Object.hasOwn(${plan.id}, ${plan.key}) ? ${plan.id}[${plan.key}] : ${JSON.stringify(plan.fallback)}`,
        )
        break
    }
  }

  let prepend = ""
  for (const [id, table] of tables) prepend += `const ${id} = ${JSON.stringify(table)};\n`
  return { s, prepend }
}

/** Every call this fold pass compiled over, keyed for the import elider. */
export function compiledRanges(calls: MergeCall[], plans?: ReadonlyMap<number, CompilePlan>): Set<string> {
  const ranges = new Set<string>()
  for (const call of calls) {
    const plan = call.staticArgs === null ? plans?.get(call.start) : undefined
    if (call.staticArgs !== null || (plan && plan.type !== "keep")) {
      ranges.add(`${call.start}:${call.end}`)
    }
  }
  return ranges
}
