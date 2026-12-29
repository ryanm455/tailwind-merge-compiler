import path from "node:path"
import { readFileSync } from "node:fs"
import { afterEach, describe, expect, test } from "bun:test"
import { withTailwindMergeCompiler } from "../../src/integrations/next"
import loader from "../../src/integrations/next/loader"
import { clearSessionCache } from "../../src/session"

describe("Next.js integration", () => {
  afterEach(() => {
    clearSessionCache()
  })

  test("adds a serializable Turbopack loader rule without discarding existing config", () => {
    const config = withTailwindMergeCompiler(
      { turbopack: { resolveAlias: { "@": "./src" } } },
      { cnModule: "src/lib/utils.ts", exportName: "cn", tsConfigFilePath: "tsconfig.json" },
    )

    expect(config.turbopack?.resolveAlias).toEqual({ "@": "./src" })
    expect(config.turbopack?.rules?.["*.{ts,tsx,js,jsx}"]).toEqual({
      condition: { not: "foreign" },
      loaders: [
        {
          loader: "tailwind-merge-compiler/next/loader",
          options: {
            cnModule: "src/lib/utils.ts",
            exportName: "cn",
            tsConfigFilePath: "tsconfig.json",
          },
        },
      ],
    })
  })

  test("supports zero-config withTailwindMergeCompiler(nextConfig)", () => {
    const config = withTailwindMergeCompiler({ reactStrictMode: true })

    expect(config.reactStrictMode).toBe(true)
    expect(config.turbopack?.rules?.["*.{ts,tsx,js,jsx}"]).toEqual({
      condition: { not: "foreign" },
      loaders: [
        {
          loader: "tailwind-merge-compiler/next/loader",
          options: {},
        },
      ],
    })
  })

  test("loads the configured merge module and returns transformed source (static and conditional)", async () => {
    const result = await runLoader(
      `import { cn } from "tailwind-merge"\nexport const button = cn("px-4", "px-6")\nexport function f(on: boolean) { return cn("py-4", on && "py-8") }`,
      {
        root: process.cwd(),
        cnModule: "playground/src/lib/utils.ts",
        tsConfigFilePath: "playground/tsconfig.app.json",
        wholeProgram: false,
      },
    )

    expect(result.code).toContain('export const button = "px-6"')
    expect(result.code).toContain('on ? "py-8" : "py-4"')
    expect(result.map).toBeDefined()
  })

  test("zero-config loader auto-discovers cnModule and supports pruneSingletons", async () => {
    const fixtureRoot = path.resolve(import.meta.dir, "../fixtures/divergence-app")
    const cnFile = path.join(fixtureRoot, "src/lib/utils.ts")
    const cnSource = readFileSync(cnFile, "utf8")

    const result = await runLoader(
      cnSource,
      {
        root: fixtureRoot,
        wholeProgram: true,
        pruneSingletons: true,
        cache: false,
      },
      cnFile,
    )

    expect(result.code).not.toContain('from "tailwind-merge"')
    expect(result.code).toContain("__twmResolve")
  })
})

function runLoader(
  source: string,
  options: Parameters<typeof withTailwindMergeCompiler>[1] = {},
  resourcePath = "/button.tsx",
): Promise<{ code: string; map: unknown }> {
  return new Promise((resolve, reject) => {
    loader.call(
      {
        resourcePath,
        async: () => (error, code, map) => {
          if (error) reject(error)
          else resolve({ code: code ?? "", map })
        },
        getOptions: () => options,
      },
      source,
    )
  })
}
