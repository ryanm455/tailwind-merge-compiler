import type { ObservedCall } from "./analyze"

export type DivergenceEntry = {
  at: string
  file: string
  line: number
  raw: string
  merged: string
  dropped: string[]
  winners: string[]
  count: number
}

export type DivergenceReport = {
  total: number
  groups: string[]
  divergences: DivergenceEntry[]
}

export type RuntimeDivergence = Omit<DivergenceEntry, "file" | "line">
export type RuntimeOutput = { total: number; groups?: string[]; divergences: RuntimeDivergence[] }
export type Coverage = { matched: number; matchedCount: number; unmatched: RuntimeDivergence[]; extra: DivergenceEntry[] }
export type CallStatus = { static: number; dynamic: number; unused: number; total: number }
export type CallStatusByKey = Map<string, "static" | "dynamic" | "unused">
export type RouteComponentClasses = { component: string; file: string; merged: string[]; dynamicCalls: number }
export type RouteClassMap = { route: string; file: string; components: RouteComponentClasses[] }

/** Collapse identical observations (same call site + result) into counts. */
export function aggregate(observations: ObservedCall[]): DivergenceEntry[] {
  const byKey = new Map<string, DivergenceEntry>()
  for (const obs of observations) {
    const key = JSON.stringify([obs.at, obs.raw, obs.merged, obs.dropped, obs.winners])
    const existing = byKey.get(key)
    if (existing) existing.count++
    else byKey.set(key, { ...obs, count: 1 })
  }
  return [...byKey.values()]
}

export function buildReport(observations: ObservedCall[]): DivergenceReport {
  const divergences = aggregate(observations)
  const groups = [
    ...new Set(
      divergences.flatMap((d) =>
        d.dropped.flatMap((dropped, i) => (d.winners[i] ? [`${dropped} < ${d.winners[i]}`] : [])),
      ),
    ),
  ].sort()
  return { total: divergences.reduce((sum, d) => sum + d.count, 0), groups, divergences }
}

/** Compare a build-time report against a runtime-measured output.json. */
export function compareWithRuntime(report: DivergenceReport, runtime: RuntimeOutput): Coverage {
  const reportKeys = new Set(report.divergences.map((d) => `${d.at}\u0000${d.merged}`))
  const unmatched: RuntimeDivergence[] = []
  const matchedKeys = new Set<string>()
  let matched = 0
  let matchedCount = 0
  for (const r of runtime.divergences) {
    const k = `${r.at}\u0000${r.merged}`
    if (reportKeys.has(k)) {
      matched++
      matchedCount += r.count
      matchedKeys.add(k)
    } else {
      unmatched.push(r)
    }
  }
  const extra = report.divergences.filter((d) => !matchedKeys.has(`${d.at}\u0000${d.merged}`))
  return { matched, matchedCount, unmatched, extra }
}

export function renderCoverage(coverage: Coverage, runtime: RuntimeOutput): string {
  const pct = runtime.divergences.length ? Math.round((coverage.matched / runtime.divergences.length) * 100) : 100
  return [
    `Runtime divergences:     ${runtime.divergences.length} entries / ${runtime.total} occurrences`,
    `Covered at build time:   ${coverage.matched} entries / ${coverage.matchedCount} occurrences  (${pct}% of entries)`,
    `Uncovered:               ${coverage.unmatched.length}`,
    `Extra (unmeasured):      ${coverage.extra.length}`,
    "",
  ].join("\n")
}

/** Graph tri-state per cn() call site (keyed `file\0line`). */
export function classifyCalls(
  observations: ObservedCall[],
  dynamicByCall: Map<string, number>,
  totalCalls: number,
): { status: CallStatus; byKey: CallStatusByKey } {
  const byKey: CallStatusByKey = new Map()
  for (const obs of observations) {
    const key = `${obs.file}\u0000${obs.line}`
    if (!byKey.has(key)) byKey.set(key, "static")
  }
  for (const key of dynamicByCall.keys()) byKey.set(key, "dynamic")

  let staticCount = 0
  let dynamicCount = 0
  for (const s of byKey.values()) {
    if (s === "static") staticCount++
    else dynamicCount++
  }
  return {
    status: { static: staticCount, dynamic: dynamicCount, unused: Math.max(0, totalCalls - staticCount - dynamicCount), total: totalCalls },
    byKey,
  }
}

/** Per-route class maps: distinct folded classes and deferred dynamic counts per component. */
export function buildRouteMaps(
  perRoot: Map<string, ObservedCall[]>,
  dynamicByRoute: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map(),
): RouteClassMap[] {
  const out: RouteClassMap[] = []
  for (const [rootKey, observations] of perRoot) {
    const idx = rootKey.lastIndexOf("#")
    const byComp = new Map<string, RouteComponentClasses>()
    const getEntry = (file: string, component: string) => {
      const compKey = `${file}\u0000${component}`
      let entry = byComp.get(compKey)
      if (!entry) byComp.set(compKey, (entry = { component, file, merged: [], dynamicCalls: 0 }))
      return entry
    }
    for (const obs of observations) {
      const entry = getEntry(obs.file, obs.at)
      if (!entry.merged.includes(obs.merged)) entry.merged.push(obs.merged)
    }
    for (const [callKey, owner] of dynamicByRoute.get(rootKey) ?? []) {
      const sep = callKey.lastIndexOf("\u0000")
      getEntry(sep >= 0 ? callKey.slice(0, sep) : callKey, owner).dynamicCalls++
    }
    out.push({
      route: rootKey.slice(idx + 1),
      file: rootKey.slice(0, idx),
      components: [...byComp.values()].sort((a, b) => a.component.localeCompare(b.component)),
    })
  }
  return out.sort((a, b) => a.route.localeCompare(b.route))
}
