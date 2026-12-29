import type { FileReport } from "./analyzer/ir"
import type { CallStatus } from "./divergence/report"

export type AnalysisSummary = {
  filesAnalysed: number
  callsTotal: number
  callsStatic: number
  callsDynamic: number
  fullyFoldable: number
}

export function summarize(reports: FileReport[]): AnalysisSummary {
  let callsStatic = 0
  let callsDynamic = 0
  let fullyFoldable = 0
  for (const report of reports) {
    if (report.allFolded) fullyFoldable++
    for (const call of report.calls) {
      if (call.staticArgs !== null) callsStatic++
      else callsDynamic++
    }
  }
  return { filesAnalysed: reports.length, callsTotal: callsStatic + callsDynamic, callsStatic, callsDynamic, fullyFoldable }
}

export function renderReport(summary: AnalysisSummary, status?: CallStatus, effectiveFiles?: number): string {
  const pct = (n: number) => (summary.callsTotal ? Math.round((n / summary.callsTotal) * 100) : 0)
  const staticPct = pct(summary.callsStatic)
  const effectivePct = pct(status ? status.static : summary.callsStatic)
  const verdict =
    summary.callsTotal === 0
      ? "No cn()/twMerge() calls found — nothing to compile."
      : effectivePct >= 70
        ? "high static ratio — worth compiling."
        : effectivePct >= 30
          ? "moderate static ratio — compile the cheap calls, keep the rest at runtime."
          : "low static ratio — mostly dynamic calls; likely not worth compiling."

  const lines = [
    "",
    `Files analysed:        ${summary.filesAnalysed}`,
    `cn()/twMerge() calls:  ${summary.callsTotal}`,
    "",
    `  static  (fixed):     ${summary.callsStatic}   ${staticPct}%`,
    ...(status
      ? [
          `  via call sites:      ${status.static}   ${pct(status.static)}%  (className props threaded through call sites)`,
          `  dynamic (retained):  ${status.dynamic}   ${pct(status.dynamic)}%`,
          `  unused  (unreached): ${status.unused}   ${pct(status.unused)}%`,
          "",
          `Effective foldable:    ${status.static}   ${effectivePct}%`,
        ]
      : [`  dynamic (retained):  ${summary.callsDynamic}   ${100 - staticPct}%`]),
    "",
    `Files fully foldable:  ${effectiveFiles ?? summary.fullyFoldable}`,
    effectiveFiles !== undefined && status !== undefined
      ? `  (${summary.fullyFoldable} fixed-only)   (cn import removable)`
      : `   (cn import removable)`,
    "",
    `Verdict: ${verdict}`,
    "",
  ]
  return lines.join("\n")
}

export const fullyFoldableFiles = (reports: FileReport[]): string[] =>
  reports.filter((r) => r.allFolded).map((r) => r.file)
