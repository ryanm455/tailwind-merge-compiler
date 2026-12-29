import path from "node:path"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import { afterEach, describe, expect, test } from "bun:test"
import type { ResolvedConfig } from "vite"
import { tailwindMergeCompiler } from "../../src/integrations/vite"
import { clearSessionCache } from "../../src/session"
import { cn } from "../../playground/src/lib/utils"

describe("Vite integration", () => {
  afterEach(() => {
    clearSessionCache()
  })

  test("folds supported source modules (static and conditional) and ignores other files", async () => {
    const plugin = tailwindMergeCompiler({ cn })
    const configResolved = plugin.configResolved
    const transform = plugin.transform
    if (typeof configResolved !== "function" || typeof transform !== "function") {
      throw new Error("expected function hooks from the Vite plugin")
    }
    await configResolved.call({} as never, { root: process.cwd(), command: "serve" } as ResolvedConfig)

    const transformed = await transform.call(
      {} as never,
      `import { cn } from "tailwind-merge"\nexport const button = cn("px-4", "px-6")\nexport function f(on: boolean) { return cn("py-4", on && "py-8") }`,
      "/button.tsx?v=1",
    )
    const code = typeof transformed === "string" ? transformed : transformed?.code
    expect(code).toContain('"px-6"')
    expect(code).toContain('on ? "py-8" : "py-4"')
    expect(code).not.toContain('from "tailwind-merge"')

    expect(await transform.call({} as never, "body {}", "/styles.css")).toBeNull()
    expect(await transform.call({} as never, "export default 1", "\0vite/preload-helper.js")).toBeNull()
  })

  test("in wholeProgram build mode, replaces tailwind-merge in the cn module with the trimmed resolver", async () => {
    const fixtureRoot = path.resolve(import.meta.dir, "../fixtures/divergence-app")
    const cnFile = path.join(fixtureRoot, "src/lib/utils.ts")
    const plugin = tailwindMergeCompiler({
      cnModule: "src/lib/utils.ts",
      wholeProgram: true,
      cache: false,
    })
    const configResolved = plugin.configResolved
    const transform = plugin.transform
    if (typeof configResolved !== "function" || typeof transform !== "function") {
      throw new Error("expected function hooks from the Vite plugin")
    }
    await configResolved.call({} as never, { root: fixtureRoot, command: "build" } as ResolvedConfig)

    const cnSource = readFileSync(cnFile, "utf8")
    const rewritten = await transform.call({} as never, cnSource, cnFile)
    expect(rewritten).not.toBeNull()
    const code = typeof rewritten === "string" ? rewritten : rewritten!.code
    expect(code).not.toContain('from "tailwind-merge"')
    expect(code).toContain("__twmResolve")
  })

  test("zero-config build auto-discovers cnModule, caches learned groups, and supports pruneSingletons", async () => {
    const fixtureRoot = path.resolve(import.meta.dir, "../fixtures/divergence-app")
    const cnFile = path.join(fixtureRoot, "src/lib/utils.ts")
    const cacheDir = mkdtempSync(path.join(os.tmpdir(), "twmc-vite-cache-"))
    try {
      const pluginUnpruned = tailwindMergeCompiler({ cacheDir })
      const pluginPruned = tailwindMergeCompiler({ cacheDir, pruneSingletons: true })

      await (pluginUnpruned.configResolved as Function)({ root: fixtureRoot, command: "build" })
      await (pluginPruned.configResolved as Function)({ root: fixtureRoot, command: "build" })

      const cacheFiles = readdirSync(cacheDir).filter((f) => f.endsWith(".json"))
      expect(cacheFiles.length).toBe(1)

      const cnSource = readFileSync(cnFile, "utf8")
      const unprunedOut = await (pluginUnpruned.transform as Function)(cnSource, cnFile)
      const prunedOut = await (pluginPruned.transform as Function)(cnSource, cnFile)

      expect(unprunedOut).not.toBeNull()
      expect(prunedOut).not.toBeNull()
      expect(unprunedOut.code).toContain("__twmResolve")
      expect(prunedOut.code).toContain("__twmResolve")
      expect(prunedOut.code.length).toBeLessThanOrEqual(unprunedOut.code.length)
    } finally {
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  test("logs a single concise summary line on wholeProgram buildEnd and stays quiet in dev mode", async () => {
    const fixtureRoot = path.resolve(import.meta.dir, "../fixtures/divergence-app")
    const logs: string[] = []
    const logger = { info: (msg: string) => logs.push(msg) }

    const buildPlugin = tailwindMergeCompiler({ cache: false })
    await (buildPlugin.configResolved as Function)({ root: fixtureRoot, command: "build", logger })
    ;(buildPlugin.buildStart as Function)()
    await (buildPlugin.transform as Function)(
      `import { cn } from "./lib/utils"\nexport const a = cn("px-4", "px-6")\nexport const b = (x: string) => cn("p-2", x)`,
      path.join(fixtureRoot, "src/sample.tsx"),
    )
    ;(buildPlugin.buildEnd as Function)()
    ;(buildPlugin.buildEnd as Function)()
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatch(
      /^\[tailwind-merge-compiler\] folded 1\/2 calls, replaced tailwind-merge \(\d+ tokens -> \d+ groups\)$/,
    )

    const disabledLogs: string[] = []
    const disabledPlugin = tailwindMergeCompiler({ cache: false, replaceCnModule: false })
    await (disabledPlugin.configResolved as Function)({
      root: fixtureRoot,
      command: "build",
      logger: { info: (msg: string) => disabledLogs.push(msg) },
    })
    ;(disabledPlugin.buildStart as Function)()
    ;(disabledPlugin.buildEnd as Function)()
    expect(disabledLogs).toEqual([
      "[tailwind-merge-compiler] folded 0/0 calls, kept tailwind-merge (disabled)",
    ])

    const devLogs: string[] = []
    const devPlugin = tailwindMergeCompiler({ cn })
    await (devPlugin.configResolved as Function)({
      root: process.cwd(),
      command: "serve",
      logger: { info: (msg: string) => devLogs.push(msg) },
    })
    ;(devPlugin.buildStart as Function)()
    ;(devPlugin.buildEnd as Function)()
    expect(devLogs).toHaveLength(0)
  })
})
