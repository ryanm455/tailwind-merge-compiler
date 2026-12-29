import { describe, expect, test } from "bun:test"
import { aggregate, buildReport, compareWithRuntime } from "../../src/divergence/report"
import type { ObservedCall } from "../../src/divergence/analyze"
import type { RuntimeOutput } from "../../src/divergence/report"

const obs = (
  at: string,
  merged: string,
  raw = `base ${merged}`,
  dropped: string[] = [],
  winners: string[] = [],
): ObservedCall => ({
  at,
  file: "/app/card.tsx",
  line: 1,
  raw,
  merged,
  dropped,
  winners,
})

describe("aggregate", () => {
  test("collapses identical observations into a count", () => {
    const entries = aggregate([
      obs("Card", "px-6"),
      obs("Card", "px-6"),
      obs("Card", "px-6"),
      obs("Card", "text-sm"),
    ])
    const byMerged = new Map(entries.map((e) => [e.merged, e.count]))
    expect(entries).toHaveLength(2)
    expect(byMerged.get("px-6")).toBe(3)
    expect(byMerged.get("text-sm")).toBe(1)
  })

  test("keeps dropped/winners when merging", () => {
    const entries = aggregate([obs("Button", "px-6", "px-4 px-6", ["px-4"], ["px-6"])])
    expect(entries[0].dropped).toEqual(["px-4"])
    expect(entries[0].winners).toEqual(["px-6"])
  })
})

describe("buildReport", () => {
  test("builds totals and deduped divergence groups", () => {
    const report = buildReport([
      obs("Card", "px-6", "px-4 px-6", ["px-4"], ["px-6"]),
      obs("Card", "px-6", "px-4 px-6", ["px-4"], ["px-6"]),
      obs("Button", "size-7", "size-9 size-7", ["size-9"], ["size-7"]),
    ])
    expect(report.total).toBe(3)
    expect(report.divergences).toHaveLength(2)
    expect(report.groups).toEqual(["px-4 < px-6", "size-9 < size-7"])
  })

  test("returns an empty report for no observations", () => {
    const report = buildReport([])
    expect(report.total).toBe(0)
    expect(report.divergences).toHaveLength(0)
    expect(report.groups).toHaveLength(0)
  })

  test("two unrelated collisions in one call become two groups, not one blob", () => {
    const report = buildReport([
      obs("Card", "p-8 rounded-lg", "p-4 rounded-md p-8 rounded-lg", ["p-4", "rounded-md"], ["p-8", "rounded-lg"]),
    ])
    expect(report.groups).toEqual(["p-4 < p-8", "rounded-md < rounded-lg"])
  })

  test("a dropped class with no discovered winner is skipped", () => {
    const report = buildReport([
      obs("Card", "p-8", "custom-1 p-8", ["custom-1"], []),
    ])
    expect(report.groups).toEqual([])
  })
})

describe("compareWithRuntime", () => {
  const runtime: RuntimeOutput = {
    total: 4,
    divergences: [
      { at: "Card", raw: "px-4 px-6", merged: "px-6", dropped: ["px-4"], winners: ["px-6"], count: 3 },
      { at: "Card", raw: "text-sm text-base", merged: "text-base", dropped: ["text-sm"], winners: ["text-base"], count: 1 },
    ],
  }

  test("matches runtime entries our report already covers", () => {
    const report = buildReport([
      obs("Card", "px-6", "px-4 px-6", ["px-4"], ["px-6"]),
      obs("Button", "size-7"),
    ])
    const coverage = compareWithRuntime(report, runtime)
    expect(coverage.matched).toBe(1)
    expect(coverage.matchedCount).toBe(3)
    expect(coverage.unmatched).toHaveLength(1)
    expect(coverage.unmatched[0].merged).toBe("text-base")
    expect(coverage.extra.map((e) => e.merged)).toEqual(["size-7"])
  })

  test("fully-covered runtime reports nothing unmatched", () => {
    const report = buildReport([obs("Card", "px-6", "px-4 px-6", ["px-4"], ["px-6"]), obs("Card", "text-base")])
    const coverage = compareWithRuntime(report, runtime)
    expect(coverage.matched).toBe(2)
    expect(coverage.unmatched).toHaveLength(0)
  })
})
