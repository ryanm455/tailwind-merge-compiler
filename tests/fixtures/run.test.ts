import { describe, expect, test } from "bun:test"
import { readdirSync, existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { Project } from "ts-morph"
import { analyzeFile } from "../../src/analyzer/analyze"
import { transform } from "../../src/index"
import { cn } from "../../playground/src/lib/utils"

const fixturesDir = path.join(import.meta.dir, "..", "fixtures")

function fixtureDirs(): string[] {
  return readdirSync(fixturesDir).filter((name) =>
    existsSync(path.join(fixturesDir, name, "input.tsx")),
  )
}

for (const name of fixtureDirs()) {
  const inputPath = path.join(fixturesDir, name, "input.tsx")
  const expectedPath = path.join(fixturesDir, name, "expected.tsx")

  describe(`fixture: ${name}`, () => {
    test("transform(input) === expected", async () => {
      const [input, expected] = await Promise.all([
        readFile(inputPath, "utf8"),
        readFile(expectedPath, "utf8"),
      ])
      const result = transform(input, inputPath, cn)
      expect(result.code).toBe(expected)
    })

    test("every folded value equals the real cn(...) result", async () => {
      const input = await readFile(inputPath, "utf8")
      const expected = await readFile(expectedPath, "utf8")
      const project = new Project()
      const sf = project.createSourceFile(inputPath, input, { overwrite: true })
      const report = analyzeFile(sf)
      for (const call of report.calls) {
        if (call.staticArgs === null) continue
        const folded = JSON.stringify(cn(...call.staticArgs))
        expect(expected).toContain(folded)
      }
    })
  })
}