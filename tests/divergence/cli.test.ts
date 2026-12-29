import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, test } from "bun:test"
import type { DivergenceAnalysis } from "../../src/divergence"

const repoRoot = path.join(import.meta.dir, "../..")
const cli = path.join(repoRoot, "src/cli.ts")
const root = path.join(repoRoot, "tests/fixtures/divergence-app")
const cnModule = path.join(root, "src/lib/utils.ts")

function runAnalyze(extraArgs: string[] = []): { exitCode: number; stdout: string; stderr: string; report?: DivergenceAnalysis } {
  const dir = mkdtempSync(path.join(tmpdir(), "twm-analyze-"))
  const out = path.join(dir, "report.json")
  const proc = Bun.spawnSync(
    ["bun", cli, "analyze", "--root", root, "--cn-module", cnModule, "--route-glob", "**/Page.tsx", "--out", out, ...extraArgs],
    { cwd: repoRoot, stdout: "pipe", stderr: "pipe" },
  )
  const report = proc.exitCode === 0 ? (JSON.parse(readFileSync(out, "utf8")) as DivergenceAnalysis) : undefined
  rmSync(dir, { recursive: true, force: true })
  return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString(), report }
}

describe("tailwind-merge-compiler analyze", () => {
  test("reports unified static + divergence output and writes JSON via --out", () => {
    const { exitCode, stdout, stderr, report } = runAnalyze()
    expect(exitCode).toBe(0)
    expect(stderr).toBe("")
    expect(report).toBeDefined()

    expect(stdout).toContain("Reachable files: 8")
    expect(stdout).toContain("merge fn module:")
    expect(stdout).toContain("Sites still shipping runtime merge machinery:")
    expect(stdout).toContain("Divergence walk:")
    expect(stdout).toContain("Route class maps")
    expect(stdout).toContain("Conflict groups (dropped < winner):")

    expect(report!.totalCalls).toBe(4)
    expect(report!.reachableFiles).toBe(8)
    expect(report!.excludedFilesWithCn).toHaveLength(1)
    expect(report!.excludedFilesWithCn[0].file).toContain("Unused.tsx")
    expect(report!.stats.roots).toBeGreaterThan(0)
    expect(report!.stats.observations).toBeGreaterThan(0)

    expect(report!.report.groups).toEqual(["p-4 < p-8", "rounded-md < rounded-lg"])

    const badge = report!.report.divergences.find((d) => d.raw === "p-4 rounded-md p-8")
    expect(badge?.dropped).toEqual(["p-4"])
    expect(badge?.winners).toEqual(["p-8"])

    const combined = report!.report.divergences.find((d) => d.raw === "p-4 rounded-md p-8 rounded-lg")
    expect(combined?.dropped).toEqual(["p-4", "rounded-md"])
    expect(combined?.winners).toEqual(["p-8", "rounded-lg"])

    expect(report!.kept).toBeDefined()
    expect(typeof report!.kept.total).toBe("number")
    expect(typeof report!.kept.rendered).toBe("number")
    expect(typeof report!.kept.unused).toBe("number")
    expect(typeof report!.kept.unattributed).toBe("number")
    expect(report!.compiledByType).toBeDefined()
  })

  test("rejects removed divergence command", () => {
    const proc = Bun.spawnSync(["bun", cli, "divergence"], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(proc.exitCode).toBe(1)
    expect(proc.stdout.toString()).toContain("Usage: tailwind-merge-compiler <analyze|build>")
  })

  test("supports --list and --verbose flags", () => {
    const compact = runAnalyze()
    const verbose = runAnalyze(["--list", "--verbose"])
    expect(compact.exitCode).toBe(0)
    expect(verbose.exitCode).toBe(0)
    expect(compact.stdout).not.toContain("raw:")
    expect(verbose.stdout).toContain("raw:")
    expect(verbose.stdout).toContain("merged:")
  })
})
