import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Project } from "ts-morph"
import { resolveModuleSpecifier } from "../../src/analyzer/imports"

function makeAppFixture(): { root: string; web: string; page: string } {
  const root = mkdtempSync(path.join(tmpdir(), "twmc-alias-"))
  const web = path.join(root, "apps/web")
  mkdirSync(path.join(web, "src/components"), { recursive: true })
  mkdirSync(path.join(web, "src/app"), { recursive: true })
  writeFileSync(
    path.join(web, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: { "@/*": ["./src/*"] },
        moduleResolution: "bundler",
        strict: true,
      },
      include: ["src/**/*"],
    }),
  )
  // The root project config deliberately has NO path aliases.
  writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { moduleResolution: "bundler", strict: true } }),
  )
  writeFileSync(path.join(web, "src/components/button.tsx"), "export function Button() { return null }\n")
  writeFileSync(path.join(web, "src/app/page.tsx"), `import { Button } from "@/components/button"\n`)
  const page = path.join(web, "src/app/page.tsx")
  return { root, web, page }
}

describe("resolveModuleSpecifier", () => {
  test("resolves a per-app @/ alias via the nearest tsconfig", () => {
    const { root, web } = makeAppFixture()
    const project = new Project({ tsConfigFilePath: path.join(root, "tsconfig.json") })
    const page = path.join(web, "src/app/page.tsx")
    const resolved = resolveModuleSpecifier(project, "@/components/button", page)
    expect(resolved).toBe(path.join(web, "src/components/button.tsx"))
  })

  test("falls back to extension candidates for relative specifiers", () => {
    const { root, web } = makeAppFixture()
    const project = new Project({ tsConfigFilePath: path.join(root, "tsconfig.json") })
    const resolved = resolveModuleSpecifier(project, "./button", path.join(web, "src/components/button.tsx"))
    expect(resolved).toBe(path.join(web, "src/components/button.tsx"))
  })

  test("skips node_modules and node: builtins", () => {
    const { root, web } = makeAppFixture()
    const project = new Project({ tsConfigFilePath: path.join(root, "tsconfig.json") })
    const page = path.join(web, "src/app/page.tsx")
    expect(resolveModuleSpecifier(project, "node:path", page)).toBeNull()
    expect(resolveModuleSpecifier(project, "react", page)).toBeNull()
  })

  test("resolves relative re-export directory index files", () => {
    const { root, web } = makeAppFixture()
    writeFileSync(path.join(web, "src/components/index.ts"), `export * from "./button"\n`)
    const project = new Project({ tsConfigFilePath: path.join(root, "tsconfig.json") })
    const page = path.join(web, "src/app/page.tsx")
    expect(resolveModuleSpecifier(project, "@/components", page)).toBe(
      path.join(web, "src/components/index.ts"),
    )
  })
})
