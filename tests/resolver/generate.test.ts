import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Project } from "ts-morph"
import { clsx } from "clsx"
import { twMerge } from "tailwind-merge"
import {
  buildResolver,
  buildFamilies,
  createResolver,
  emitGroupedResolverSource,
  learnGroupClaims,
  parsePair,
  parseToken,
  pruneSingletonGroups,
  scanFrontierTokens,
  scanScopedFrontierTokens,
  transformCnModule,
  validateResolver,
  type LearnedGroups,
} from "../../src/resolver/generate"
import { analyzeDivergences } from "../../src/divergence"
import type { CnFn } from "../../src/config/loadCn"
import { isClsxPackage, isMergePackage } from "../../src/analyzer/packages"
import {
  computeTokensHash,
  defaultCacheDir,
  readCachedGroups,
  writeCachedGroups,
} from "../../src/config/cache"

const cn: CnFn = (...args: unknown[]) => twMerge(...(args as string[]))

describe("parseToken", () => {
  test("splits top-level modifiers only (bracket/paren aware)", () => {
    expect(parseToken("hover:bg-blue-500")).toEqual({ modifiers: ["hover"], important: false, base: "bg-blue-500" })
    expect(parseToken("[--data-lead:4rem]")).toEqual({ modifiers: [], important: false, base: "[--data-lead:4rem]" })
    expect(parseToken("has-[>svg]:px-3")).toEqual({ modifiers: ["has-[>svg]"], important: false, base: "px-3" })
    expect(parseToken("hover:focus:bg-red-500")).toEqual({
      modifiers: ["hover", "focus"],
      important: false,
      base: "bg-red-500",
    })
  })

  test("detects the important marker on either end and keeps opacity postfix in base", () => {
    expect(parseToken("!bg-blue-500")).toEqual({ modifiers: [], important: true, base: "bg-blue-500" })
    expect(parseToken("bg-blue-500!")).toEqual({ modifiers: [], important: true, base: "bg-blue-500" })
    expect(parseToken("hover:!bg-red-500")).toEqual({ modifiers: ["hover"], important: true, base: "bg-red-500" })
    expect(parseToken("bg-red-500/50")).toEqual({ modifiers: [], important: false, base: "bg-red-500/50" })
  })
})

describe("parsePair", () => {
  test("parses a dropped < winner pair", () => {
    expect(parsePair("px-4 < px-6")).toEqual(["px-4", "px-6"])
  })
  test("returns null without a winner", () => {
    expect(parsePair("px-4")).toBeNull()
    expect(parsePair("")).toBeNull()
  })
})

describe("buildFamilies", () => {
  test("unions transitively conflict-linked pairs into one family", () => {
    const families = buildFamilies(["px-4 < px-6", "px-6 < px-2", "p-4 < px-4"])
    expect(families).toEqual([["p-4", "px-2", "px-4", "px-6"]])
  })

  test("keeps unrelated conflicts in separate families", () => {
    const families = buildFamilies(["px-4 < px-6", "rounded-md < rounded-lg"])
    expect(families).toHaveLength(2)
  })

  test("conflicts across modifier contexts merge through their base", () => {
    const families = buildFamilies(["hover:bg-red-500 < hover:bg-blue-500", "bg-blue-500 < bg-green-500"])
    expect(families).toEqual([["bg-blue-500", "bg-green-500", "bg-red-500"]])
  })
})

describe("buildResolver / validateResolver", () => {
  // The class vocabulary the divergence pass observed, and the raws/merged it
  // recorded. Builds the resolver and checks it reproduces the real cn.
  const vocabulary = [
    "bg-blue-500",
    "bg-red-500",
    "foo",
    "p-4",
    "p-8",
    "px-2",
    "px-6",
    "size-7",
    "size-9",
    "w-10",
  ]
  const { resolve } = buildResolver(vocabulary, cn)

  test("validates every observed divergence for free", () => {
    const divergences = [
      { raw: "p-4 p-8", merged: "p-8" },
      { raw: "px-6 p-4", merged: "p-4" },
      { raw: "px-2 px-6", merged: "px-6" },
      { raw: "size-9 size-7", merged: "size-7" },
    ]
    const v = validateResolver(resolve, divergences)
    expect(v.failed).toBe(0)
    expect(v.passed).toBe(divergences.length)
  })

  test("reproduces the asymmetric claim behaviour of tailwind-merge", () => {
    // `p` claims `px` but `px` claims nothing: order decides the survivor.
    expect(resolve("p-4 px-6")).toBe("p-4 px-6")
    expect(resolve("px-6 p-4")).toBe("p-4")
    expect(resolve("p-4 px-6 p-8")).toBe("p-8")
  })

  test("dedupes exact duplicate tokens for both known and singleton/unknown classes", () => {
    expect(resolve("p-4 p-4")).toBe("p-4")
    expect(resolve("foo bar foo")).toBe("bar foo")
    expect(resolve("p-4 foo p-8 foo")).toBe("p-8 foo")
    expect(resolve("hover:foo foo")).toBe("hover:foo foo")
    expect(resolve("foo !foo")).toBe("foo !foo")
    expect(resolve("!foo foo!")).toBe("foo!")
  })

  test("conflict resolution is per modifier context", () => {
    expect(resolve("hover:bg-red-500 hover:bg-blue-500")).toBe("hover:bg-blue-500")
    expect(resolve("hover:bg-red-500 bg-blue-500")).toBe("hover:bg-red-500 bg-blue-500")
  })

  test("respects the important modifier (never collides with non-important)", () => {
    expect(resolve("bg-red-500 !bg-blue-500")).toBe("bg-red-500 !bg-blue-500")
    expect(resolve("!bg-red-500 !bg-blue-500")).toBe("!bg-blue-500")
  })

  test("the emitted table is dependency-free JSON-ish JS", () => {
    const source = emitGroupedResolverSource({ groups: [["p-4", "p-8"], ["flex"]], crossClaims: {} })
    expect(source).toContain("const __twmG")
    expect(source).toContain("__twmResolve")
    expect(source).not.toContain("require(")
    expect(source).not.toContain("import ")
  })
})

describe("transformCnModule", () => {
  const auditBody = `
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/**
 * TEMPORARY runtime recorder of what tailwind-merge actually does.
 */
type CnAudit = { total: number };

function winnerOf(a: string, b: string[]): string {
  return b.find((k) => twMerge(a + " " + k) === k) ?? "(none)";
}

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
`
  function rewrite(source: string) {
    const project = new Project({ useInMemoryFileSystem: true })
    const sf = project.createSourceFile("/lib/utils.ts", source, { overwrite: true })
    return transformCnModule(source, sf, "cn", `const __twmClaims = {};\n`)
  }

  test("removes tailwind-merge imports and the audit instrumentation while keeping clsx", () => {
    const out = rewrite(auditBody)
    expect(out).not.toBeNull()
    const code = out!.code
    expect(code).toContain("clsx")
    expect(code).toContain("ClassValue")
    expect(code).not.toContain('from "tailwind-merge"')
    expect(code).not.toContain("twMerge")
    expect(code).toContain("const __twmClaims")
    expect(code).toContain("return __twmResolve(clsx(inputs));")
    expect(code).toContain("export function cn(")
  })

  test("preserves unrelated exports and statements", () => {
    const out = rewrite(auditBody + `\nexport function formatDate(d: Date): string { return d.toISOString() }\n`)
    expect(out).not.toBeNull()
    expect(out!.code).toContain("formatDate")
    expect(out!.code).toContain("d.toISOString()")
  })

  test("handles a leading directive by keeping it first", () => {
    const out = rewrite(`"use client";\n` + auditBody)
    expect(out).not.toBeNull()
    const code = out!.code
    expect(code.startsWith(`"use client";`)).toBe(true)
    expect(code.indexOf("const __twmClaims")).toBeGreaterThan(code.indexOf(`"use client";`))
  })

  test("rewrites an arrow-function cn export", () => {
    const src = `import { clsx, type ClassValue } from "clsx"\nimport { twMerge } from "tailwind-merge"\nexport const cn = (...inputs: ClassValue[]) => twMerge(clsx(...inputs))\n`
    const out = rewrite(src)
    expect(out).not.toBeNull()
    expect(out!.code).toContain("export const cn = (...inputs: ClassValue[]) => __twmResolve(clsx(...inputs))")
    expect(out!.code).not.toContain("twMerge")
    expect(out!.code).toContain("clsx")
  })

  test("bails when a kept statement still reaches the removed modules", () => {
    const src =
      `import { clsx, type ClassValue } from "clsx"\nimport { twMerge } from "tailwind-merge"\nexport function cn(...inputs: ClassValue[]) { return twMerge(clsx(...inputs)) }\n` +
      `export const other = twMerge("a", "b")\n`
    const out = rewrite(src)
    expect(out).toBeNull()
  })

  test("does not bail when a kept statement uses clsx", () => {
    const src =
      `import { clsx, type ClassValue } from "clsx"\nimport { twMerge } from "tailwind-merge"\nexport function cn(...inputs: ClassValue[]) { return twMerge(clsx(...inputs)) }\n` +
      `export const other = clsx("a", "b")\n`
    const out = rewrite(src)
    expect(out).not.toBeNull()
    expect(out!.code).toContain(`export const other = clsx("a", "b")`)
  })

  test("the rewritten module is syntax-valid TypeScript", () => {
    const helpers = emitGroupedResolverSource({ groups: [], crossClaims: {} })
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/node_modules/clsx/index.d.ts",
      'export type ClassValue = any;\nexport function clsx(...inputs: ClassValue[]): string;\n',
    )
    const sf = project.createSourceFile("/lib/utils.ts", auditBody, { overwrite: true })
    const rewritten = transformCnModule(auditBody, sf, "cn", helpers)
    expect(rewritten).not.toBeNull()
    project.createSourceFile("/lib/utils.ts", rewritten!.code, { overwrite: true })
    const diagnostics = project
      .getSourceFile("/lib/utils.ts")!
      .getPreEmitDiagnostics()
      .map((d) => d.getMessageText().toString())
      .filter((m) => !m.includes("'process'") && !m.includes("process.env"))
    expect(diagnostics).toEqual([])
  })

  test("rewritten cn module resolves object and array arguments through clsx", () => {
    const helpers = emitGroupedResolverSource({ groups: [], crossClaims: {} }, "js")
    const project = new Project({ useInMemoryFileSystem: true })
    const sf = project.createSourceFile("/lib/utils.ts", auditBody, { overwrite: true })
    const rewritten = transformCnModule(auditBody, sf, "cn", helpers)
    expect(rewritten).not.toBeNull()

    const transpiler = new Bun.Transpiler({ loader: "ts" })
    const js = transpiler.transformSync(rewritten!.code)
    const cleanJs = js.replace(/import\s+[^;]+;/g, "").replace(/export\s+/g, "")
    const instantiateCn = new Function("clsx", `${cleanJs}\nreturn cn;`)
    const rewrittenCn = instantiateCn(clsx)

    expect(rewrittenCn("base", { active: true, disabled: false })).toBe("base active")
    expect(rewrittenCn("base", ["px-4", "py-2"])).toBe("base px-4 py-2")
    expect(rewrittenCn("base", ["a", ["b", "c"]])).toBe("base a b c")
  })

  test("handles cn module importing clsx without ClassValue", () => {
    const src = `import { clsx } from "clsx"\nimport { twMerge } from "tailwind-merge"\nexport function cn(...inputs: string[]) { return twMerge(clsx(inputs)) }\n`
    const out = rewrite(src)
    expect(out).not.toBeNull()
    expect(out!.code).not.toContain("ClassValue")
    expect(out!.code).toContain("export function cn(...inputs: string[]) { return __twmResolve(clsx(inputs)) }")
  })

  test("handles cn module importing clsx aliased as cx", () => {
    const src = `import { clsx as cx } from "clsx"\nimport { twMerge } from "tailwind-merge"\nexport function cn(...inputs: string[]) { return twMerge(cx(inputs)) }\n`
    const helpers = emitGroupedResolverSource({ groups: [], crossClaims: {} }, "js")
    const project = new Project({ useInMemoryFileSystem: true })
    const sf = project.createSourceFile("/lib/utils.ts", src, { overwrite: true })
    const out = transformCnModule(src, sf, "cn", helpers)
    expect(out).not.toBeNull()
    expect(out!.code).not.toContain("ClassValue")
    expect(out!.code).toContain("export function cn(...inputs: string[]) { return __twmResolve(cx(inputs)) }")
    const transpiler = new Bun.Transpiler({ loader: "ts" })
    const js = transpiler.transformSync(out!.code)
    const cleanJs = js.replace(/import\s+[^;]+;/g, "").replace(/export\s+/g, "")
    const instantiateCn = new Function("cx", `${cleanJs}\nreturn cn;`)
    const rewrittenCn = instantiateCn(clsx)
    expect(rewrittenCn("base", { active: true })).toBe("base active")
  })

  test("handles cn module importing clsx as default import", () => {
    const src = `import clsx from "clsx"\nimport { twMerge } from "tailwind-merge"\nexport function cn(...inputs: string[]) { return twMerge(clsx(inputs)) }\n`
    const out = rewrite(src)
    expect(out).not.toBeNull()
    expect(out!.code).not.toContain("ClassValue")
    expect(out!.code).toContain("export function cn(...inputs: string[]) { return __twmResolve(clsx(inputs)) }")
  })

  test("bails when twMerge does not have exactly one argument", () => {
    const src = `import { twMerge } from "tailwind-merge"\nexport const cn = (...inputs: string[]) => twMerge(...inputs)\n`
    const out = rewrite(src)
    expect(out).toBeNull()
  })

  test("handles cn module importing twMerge with alias", () => {
    const src = `import { clsx, type ClassValue } from "clsx"\nimport { twMerge as tw } from "tailwind-merge"\nexport function cn(...inputs: ClassValue[]) { return tw(clsx(inputs)) }\n`
    const out = rewrite(src)
    expect(out).not.toBeNull()
    expect(out!.code).not.toContain("tailwind-merge")
    expect(out!.code).toContain("return __twmResolve(clsx(inputs))")
  })

  test("handles cn module using extendTailwindMerge", () => {
    const src =
      `import { clsx, type ClassValue } from "clsx"\n` +
      `import { extendTailwindMerge } from "tailwind-merge"\n` +
      `const customTwMerge = extendTailwindMerge({ extend: { classGroups: { foo: ["foo-1"] } } })\n` +
      `export function cn(...inputs: ClassValue[]) { return customTwMerge(clsx(inputs)) }\n`
    const out = rewrite(src)
    expect(out).not.toBeNull()
    expect(out!.code).not.toContain("tailwind-merge")
    expect(out!.code).not.toContain("extendTailwindMerge")
    expect(out!.code).not.toContain("customTwMerge")
    expect(out!.code).toContain("return __twmResolve(clsx(inputs))")
  })

  test("handles cn module with twMerge in doc comment without bailing", () => {
    const src =
      `import { clsx, type ClassValue } from "clsx"\n` +
      `import { twMerge } from "tailwind-merge"\n` +
      `/**\n * A helper that wraps twMerge and clsx.\n */\n` +
      `export function cn(...inputs: ClassValue[]) { return twMerge(clsx(inputs)) }\n`
    const out = rewrite(src)
    expect(out).not.toBeNull()
    expect(out!.code).toContain("wraps twMerge and clsx")
    expect(out!.code).toContain("return __twmResolve(clsx(inputs))")
  })

  test("preserves constants and helpers declared before cn", () => {
    const src =
      `import { type ClassValue, clsx } from "clsx"\n` +
      `import { twMerge } from "tailwind-merge"\n` +
      `export const BREAKPOINTS = { sm: 640, lg: 1024 }\n` +
      `export function cn(...inputs: ClassValue[]) { return twMerge(clsx(inputs)) }\n` +
      `export function widthFor(k: keyof typeof BREAKPOINTS) { return BREAKPOINTS[k] }\n`
    const out = rewrite(src)
    expect(out).not.toBeNull()
    expect(out!.code).toContain("export const BREAKPOINTS = { sm: 640, lg: 1024 }")
    expect(out!.code).toContain("export function widthFor(k: keyof typeof BREAKPOINTS) { return BREAKPOINTS[k] }")
    expect(out!.code).toContain("return __twmResolve(clsx(inputs))")
  })

  test("preserves constants and helpers declared after cn", () => {
    const src =
      `import { type ClassValue, clsx } from "clsx"\n` +
      `import { twMerge } from "tailwind-merge"\n` +
      `export function cn(...inputs: ClassValue[]) { return twMerge(clsx(inputs)) }\n` +
      `export const BREAKPOINTS = { sm: 640, lg: 1024 }\n` +
      `export function widthFor(k: keyof typeof BREAKPOINTS) { return BREAKPOINTS[k] }\n`
    const out = rewrite(src)
    expect(out).not.toBeNull()
    expect(out!.code).toContain("export const BREAKPOINTS = { sm: 640, lg: 1024 }")
    expect(out!.code).toContain("export function widthFor(k: keyof typeof BREAKPOINTS) { return BREAKPOINTS[k] }")
    expect(out!.code).toContain("return __twmResolve(clsx(inputs))")
  })

  test("bails when a statement referencing a removed binding is used by another export", () => {
    const src =
      `import { clsx, type ClassValue } from "clsx"\n` +
      `import { extendTailwindMerge } from "tailwind-merge"\n` +
      `const customTwMerge = extendTailwindMerge({ extend: { classGroups: { foo: ["foo-1"] } } })\n` +
      `export function cn(...inputs: ClassValue[]) { return customTwMerge(clsx(inputs)) }\n` +
      `export function other(...inputs: ClassValue[]) { return customTwMerge(clsx(inputs)) }\n`
    const out = rewrite(src)
    expect(out).toBeNull()
  })

  test("rewrites `export { cn } from \"cn\"` into a standalone resolver with inline __twmClsx", () => {
    const src = `"use client";\nexport { cn } from "cn";\nexport const label = "ok";\n`
    const vocabulary = ["px-4", "px-6", "p-4", "bg-red-500", "bg-blue-500"]
    const { groups, crossClaims } = buildResolver(vocabulary, cn)
    const resolverSrc = emitGroupedResolverSource({ groups, crossClaims }, "ts")
    const project = new Project({ useInMemoryFileSystem: true })
    const sf = project.createSourceFile("/lib/utils.ts", src, { overwrite: true })
    const out = transformCnModule(src, sf, "cn", resolverSrc)
    expect(out).not.toBeNull()
    const code = out!.code
    expect(code.startsWith(`"use client";`)).toBe(true)
    expect(code).not.toContain('from "cn"')
    expect(code).toContain("export function cn(")
    expect(code).toContain("__twmClsx")
    expect(code).toContain('export const label = "ok";')

    // Verify strict TypeScript type-check passes
    project.createSourceFile("/lib/utils.ts", code, { overwrite: true })
    const diagnostics = project
      .getSourceFile("/lib/utils.ts")!
      .getPreEmitDiagnostics()
      .map((d) => d.getMessageText().toString())
    expect(diagnostics).toEqual([])

    // Transpile and execute rewritten cn
    const transpiler = new Bun.Transpiler({ loader: "ts" })
    const js = transpiler.transformSync(code).replace(/export\s+/g, "")
    const rewrittenCn = new Function(`${js}\nreturn cn;`)() as CnFn

    expect(rewrittenCn("px-4", "px-6")).toBe("px-6")
    expect(rewrittenCn("px-6", "p-4")).toBe("p-4")
    expect(rewrittenCn("p-4", "px-6")).toBe("p-4 px-6")
    expect(rewrittenCn("hover:bg-red-500", "hover:bg-blue-500")).toBe("hover:bg-blue-500")
    expect(rewrittenCn("bg-red-500", "!bg-blue-500")).toBe("bg-red-500 !bg-blue-500")
    expect(rewrittenCn("base", { active: true, disabled: false }, null, undefined, false, 0, true)).toBe("base active")
    expect(rewrittenCn("a", ["b", ["c", { d: 1, e: 0 }]])).toBe("a b c d")
    expect(rewrittenCn("a", 42)).toBe("a 42")
  })

  test("rewrites `import { createCn } from \"cn/config\"; export const cn = createCn(...)`", () => {
    const src =
      `import { createCn, fromTheme } from "cn/config";\n` +
      `export const cn = createCn({ extend: { classGroups: { foo: [fromTheme("spacing")] } } });\n`
    const vocabulary = ["px-2", "px-6", "p-4", "text-sm", "text-lg"]
    const { groups, crossClaims } = buildResolver(vocabulary, cn)
    const resolverSrc = emitGroupedResolverSource({ groups, crossClaims }, "ts")
    const project = new Project({ useInMemoryFileSystem: true })
    const sf = project.createSourceFile("/lib/utils.ts", src, { overwrite: true })
    const out = transformCnModule(src, sf, "cn", resolverSrc)
    expect(out).not.toBeNull()
    const code = out!.code
    expect(code).not.toContain('from "cn/config"')
    expect(code).not.toContain("createCn")
    expect(code).not.toContain("fromTheme")
    expect(code).toContain("export const cn = (...inputs: unknown[]) => __twmResolve(__twmClsx(inputs));")

    // Transpile and execute rewritten cn
    const transpiler = new Bun.Transpiler({ loader: "ts" })
    const js = transpiler.transformSync(code).replace(/export\s+/g, "")
    const rewrittenCn = new Function(`${js}\nreturn cn;`)() as CnFn

    expect(rewrittenCn("px-2", "px-6")).toBe("px-6")
    expect(rewrittenCn("px-6", "p-4")).toBe("p-4")
    expect(rewrittenCn("text-sm", ["text-lg", { active: true, off: false }])).toBe("text-lg active")
  })

  test("rewrites `createTwMerge` from cn/config and `createCn` from cn/engine", () => {
    const cfgSrc =
      `import { createTwMerge } from "cn/config";\n` +
      `export const cn = createTwMerge({ extend: {} });\n`
    const cfgOut = rewrite(cfgSrc)
    expect(cfgOut).not.toBeNull()
    expect(cfgOut!.code).not.toContain('from "cn/config"')
    expect(cfgOut!.code).toContain("__twmResolve(__twmClsx(inputs))")

    const engSrc =
      `import { createCn } from "cn/engine";\n` +
      `import tables from "./cn-tables";\n` +
      `export const cn = createCn(tables);\n`
    const engOut = rewrite(engSrc)
    expect(engOut).not.toBeNull()
    expect(engOut!.code).not.toContain('from "cn/engine"')
    expect(engOut!.code).toContain("__twmResolve(__twmClsx(inputs))")
  })

  test("reuses existing full clsx import for createCn instead of emitting __twmClsx", () => {
    const src =
      `import { clsx } from "clsx";\n` +
      `import { createCn } from "cn/config";\n` +
      `export const cn = createCn({});\n`
    const out = rewrite(src)
    expect(out).not.toBeNull()
    expect(out!.code).toContain("__twmResolve(clsx(inputs))")
    expect(out!.code).not.toContain("__twmClsx")
  })

  test("preserves clsx when imported alongside cn from \"cn\"", () => {
    const src =
      `import { cn as baseCn, clsx } from "cn";\n` +
      `export function cn(...inputs: unknown[]) { return baseCn(clsx(inputs)); }\n` +
      `export const join = clsx;\n`
    const out = rewrite(src)
    expect(out).not.toBeNull()
    expect(out!.code).toContain(`import { clsx } from "cn";`)
    expect(out!.code).toContain("return __twmResolve(clsx(inputs));")
    expect(out!.code).toContain("export const join = clsx;")
  })

  test("bails on mixed re-export `export { cn, twJoin } from \"cn\"`", () => {
    const src = `export { cn, twJoin } from "cn";\n`
    expect(rewrite(src)).toBeNull()
  })
})

describe("package classification (isMergePackage / isClsxPackage)", () => {
  test("isMergePackage accepts tailwind-merge and cn merge entries and rejects others", () => {
    expect(isMergePackage("tailwind-merge")).toBe(true)
    expect(isMergePackage("tailwind-merge/es5")).toBe(true)
    expect(isMergePackage("cn")).toBe(true)
    expect(isMergePackage("cn/config")).toBe(true)
    expect(isMergePackage("cn/engine")).toBe(true)

    expect(isMergePackage("cn/lite")).toBe(false)
    expect(isMergePackage("clsx")).toBe(false)
    expect(isMergePackage("clsx/lite")).toBe(false)
    expect(isMergePackage("my-cn-util")).toBe(false)
    expect(isMergePackage("lucide-icons")).toBe(false)
    expect(isMergePackage("@acme/cn")).toBe(false)
  })

  test("isClsxPackage accepts clsx, clsx/lite, and cn/lite only", () => {
    expect(isClsxPackage("clsx")).toBe(true)
    expect(isClsxPackage("clsx/lite")).toBe(true)
    expect(isClsxPackage("cn/lite")).toBe(true)

    expect(isClsxPackage("cn")).toBe(false)
    expect(isClsxPackage("cn/config")).toBe(false)
    expect(isClsxPackage("tailwind-merge")).toBe(false)
    expect(isClsxPackage("my-clsx")).toBe(false)
  })
})

describe("resolver reproduces tailwind-merge end to end", () => {
  const vocabulary = [
    "basis-4",
    "flex",
    "gap-2",
    "gap-x-4",
    "h-10",
    "inline-flex",
    "p-2",
    "size-9",
    "w-10",
  ]
  const resolve = buildResolver(vocabulary, cn).resolve

  const cases = [
    "flex flex",
    "flex inline-flex flex",
    "inline-flex flex",
    "p-2 p-2",
    "size-9 w-10",
    "w-10 size-9",
    "size-9 h-10",
    "h-10 size-9",
    "gap-2 gap-x-4",
    "gap-x-4 gap-2",
    "basis-4 flex",
    "flex basis-4",
    "p-2 size-9 w-10 h-10",
  ]
  for (const input of cases) {
    test(`${JSON.stringify(input)} resolves like tailwind-merge`, () => {
      expect(resolve(input)).toBe(twMerge(input))
    })
  }
})

describe("group-compressed resolver and source token scanning", () => {
  test("disambiguates arbitrary value types and cross-group claims (unlike naive bracket checks)", () => {
    const tokens = [
      "text-sm",
      "text-lg",
      "text-[14px]",
      "text-[#fff]",
      "text-red-500",
      "leading-5",
      "leading-none",
      "bg-[url(/a.png)]",
      "bg-[#000]",
      "bg-red-500",
    ]
    const { resolve, groups } = buildResolver(tokens, cn)
    // Arbitrary length text-[14px] collides with font-size (text-sm), NOT color (text-[#fff])
    expect(resolve("text-sm text-[14px]")).toBe(twMerge("text-sm text-[14px]"))
    expect(resolve("text-[14px] text-[#fff]")).toBe(twMerge("text-[14px] text-[#fff]"))
    expect(resolve("text-red-500 text-[#fff]")).toBe(twMerge("text-red-500 text-[#fff]"))
    expect(resolve("leading-5 text-sm")).toBe(twMerge("leading-5 text-sm"))
    expect(resolve("text-sm leading-5")).toBe(twMerge("text-sm leading-5"))
    expect(resolve("bg-[url(/a.png)] bg-[#000]")).toBe(twMerge("bg-[url(/a.png)] bg-[#000]"))
    expect(resolve("bg-red-500 bg-[#000]")).toBe(twMerge("bg-red-500 bg-[#000]"))
    // Equivalence compression: fewer groups than tokens
    expect(groups.length).toBeLessThan(tokens.length)
  })
})

describe("disk cache for learned groups", () => {
  function withTempDir(fn: (dir: string) => void) {
    const dir = mkdtempSync(path.join(tmpdir(), "twmc-cache-"))
    try {
      fn(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test("defaultCacheDir points under node_modules/.cache", () => {
    expect(defaultCacheDir("/repo/apps/web")).toBe(
      path.join("/repo/apps/web", "node_modules", ".cache", "tailwind-merge-compiler"),
    )
  })

  test("computeTokensHash is order-independent and deduplicating", () => {
    const h1 = computeTokensHash(["p-4", "flex", "p-4", "bg-red-500"])
    const h2 = computeTokensHash(["bg-red-500", "flex", "p-4"])
    const h3 = computeTokensHash(["bg-red-500", "flex", "p-8"])
    expect(h1).toBe(h2)
    expect(h1).not.toBe(h3)
    expect(h1).toMatch(/^[a-f0-9]{64}$/)
  })

  test("writeCachedGroups / readCachedGroups round-trip and miss on hash change", () => {
    withTempDir((dir) => {
      const learned: LearnedGroups = {
        groups: [["flex"], ["p-4", "p-8"], ["px-2", "px-6"]],
        crossClaims: { 1: [2] },
      }
      const cnHash = "aaaa1111bbbb2222cccc3333dddd4444"
      const tokensHash = computeTokensHash(["flex", "p-4", "p-8", "px-2", "px-6"])

      expect(readCachedGroups(dir, cnHash, tokensHash)).toBeNull()
      writeCachedGroups(dir, cnHash, tokensHash, learned)

      expect(readCachedGroups(dir, cnHash, tokensHash)).toEqual(learned)
      expect(readCachedGroups(dir, "different-cn-hash-0000", tokensHash)).toBeNull()
      expect(readCachedGroups(dir, cnHash, "different-tok-hash-000")).toBeNull()
    })
  })

  test("readCachedGroups gracefully handles corrupt JSON, bad version, and bad indices", () => {
    withTempDir((dir) => {
      const cnHash = "11112222333344445555666677778888"
      const tokensHash = "aaaabbbbccccddddeeeeffff00001111"
      const cacheFile = path.join(dir, `v1-${cnHash.slice(0, 16)}-${tokensHash.slice(0, 16)}.json`)

      writeFileSync(cacheFile, "{not valid json", "utf8")
      expect(readCachedGroups(dir, cnHash, tokensHash)).toBeNull()

      writeFileSync(
        cacheFile,
        JSON.stringify({ version: 99, cnHash, tokensHash, groups: [["flex"]], crossClaims: {} }),
        "utf8",
      )
      expect(readCachedGroups(dir, cnHash, tokensHash)).toBeNull()

      // Prefix matches filename, full hash mismatches
      writeFileSync(
        cacheFile,
        JSON.stringify({
          version: 1,
          cnHash: `${cnHash.slice(0, 16)}mismatch`,
          tokensHash,
          groups: [["flex"]],
          crossClaims: {},
        }),
        "utf8",
      )
      expect(readCachedGroups(dir, cnHash, tokensHash)).toBeNull()

      // Out-of-bounds crossClaims target index
      writeFileSync(
        cacheFile,
        JSON.stringify({ version: 1, cnHash, tokensHash, groups: [["flex"]], crossClaims: { 0: [5] } }),
        "utf8",
      )
      expect(readCachedGroups(dir, cnHash, tokensHash)).toBeNull()
    })
  })

  test("writeCachedGroups swallows I/O errors when cacheDir is not a directory", () => {
    withTempDir((dir) => {
      const blocker = path.join(dir, "not-a-dir")
      writeFileSync(blocker, "hello", "utf8")
      expect(() =>
        writeCachedGroups(blocker, "cn-hash-1234567890", "tok-hash-1234567890", {
          groups: [["flex"]],
          crossClaims: {},
        }),
      ).not.toThrow()
      expect(readFileSync(blocker, "utf8")).toBe("hello")
    })
  })

  test("buildResolver hits disk cache on second call without invoking cn", () => {
    withTempDir((dir) => {
      const tokens = ["flex", "p-4", "p-8", "px-2", "px-6", "size-7", "w-10"]
      const cnHash = "deadbeefcafebabe1234567890abcdef"
      let calls = 0
      const countingCn: CnFn = (...args: unknown[]) => {
        calls++
        return twMerge(...(args as string[]))
      }

      const first = buildResolver(tokens, countingCn, { cacheDir: dir, cnHash })
      expect(calls).toBeGreaterThan(0)
      expect(first.resolve("px-6 p-4")).toBe("p-4")
      // Default pruneSingletons drops isolated singleton "flex"
      expect(first.groups.flat()).not.toContain("flex")
      expect(first.resolve("flex flex")).toBe("flex")

      // Second call with pruneSingletons: true should hit cache (0 cn calls)
      calls = 0
      const secondPruned = buildResolver(tokens, countingCn, {
        cacheDir: dir,
        cnHash,
        pruneSingletons: true,
      })
      expect(calls).toBe(0)
      expect(secondPruned.groups).toEqual(first.groups)
      expect(secondPruned.resolve("px-6 p-4")).toBe("p-4")
      expect(secondPruned.resolve("size-7 w-10")).toBe("size-7 w-10")
      expect(secondPruned.resolve("w-10 size-7")).toBe("size-7")

      // Third call with explicit pruneSingletons: false still gets the unpruned groups from cache
      calls = 0
      const thirdUnpruned = buildResolver(tokens, countingCn, {
        cacheDir: dir,
        cnHash,
        pruneSingletons: false,
      })
      expect(calls).toBe(0)
      expect(thirdUnpruned.groups.flat()).toContain("flex")
      expect(thirdUnpruned.groups.length).toBeGreaterThan(first.groups.length)

      // Different cnHash misses cache
      calls = 0
      buildResolver(tokens, countingCn, { cacheDir: dir, cnHash: "0000000000000000other" })
      expect(calls).toBeGreaterThan(0)
    })
  })
})

describe("pruneSingletonGroups", () => {
  test("drops isolated singletons while preserving multi-token and cross-claim groups with remapped indices", () => {
    const input: LearnedGroups = {
      groups: [
        ["isolate-a"], // 0 -> dropped
        ["p-4", "p-8"], // 1 -> kept as 0
        ["isolate-b"], // 2 -> dropped
        ["px-6"], // 3 -> kept as 1 (claimed by p-4/p-8)
        ["size-9"], // 4 -> kept as 2 (claims w-10)
        ["isolate-c"], // 5 -> dropped (self-claim only ignored)
        ["w-10"], // 6 -> kept as 3 (claimed by size-9)
        ["bg-red-500", "bg-blue-500"], // 7 -> kept as 4
      ],
      crossClaims: {
        1: [3],
        4: [6],
        5: [5],
      },
    }
    const pruned = pruneSingletonGroups(input)
    expect(pruned).toEqual({
      groups: [["p-4", "p-8"], ["px-6"], ["size-9"], ["w-10"], ["bg-red-500", "bg-blue-500"]],
      crossClaims: {
        0: [1],
        2: [3],
      },
    })
  })

  test("buildResolver prunes isolated singletons by default and supports pruneSingletons: false opt-out", () => {
    const tokens = ["block", "sticky", "p-4", "p-8", "px-6", "size-7", "w-10", "not-a-tw-class"]
    const unpruned = buildResolver(tokens, cn, { pruneSingletons: false })
    const pruned = buildResolver(tokens, cn)

    // `block` and `sticky` are singletons with no cross-claims in this vocab
    expect(unpruned.groups.flat()).toContain("sticky")
    expect(pruned.groups.length).toBeLessThan(unpruned.groups.length)
    expect(pruned.groups.flat()).not.toContain("sticky")
    expect(pruned.groups.flat()).toContain("p-4")
    expect(pruned.groups.flat()).toContain("px-6")
    expect(pruned.groups.flat()).toContain("size-7")
    expect(pruned.groups.flat()).toContain("w-10")

    expect(pruned.resolve("p-4 p-8")).toBe(twMerge("p-4 p-8"))
    expect(pruned.resolve("px-6 p-4")).toBe(twMerge("px-6 p-4"))
    expect(pruned.resolve("p-4 px-6")).toBe(twMerge("p-4 px-6"))
    expect(pruned.resolve("w-10 size-7")).toBe(twMerge("w-10 size-7"))
    expect(pruned.resolve("size-7 w-10")).toBe(twMerge("size-7 w-10"))
    // Isolated singletons remain untouched and dedupe identically
    expect(pruned.resolve("sticky")).toBe("sticky")
    expect(pruned.resolve("sticky sticky")).toBe(twMerge("sticky sticky"))
    expect(pruned.resolve("hover:sticky hover:sticky")).toBe(twMerge("hover:sticky hover:sticky"))
    expect(pruned.resolve("hover:sticky sticky")).toBe(twMerge("hover:sticky sticky"))
    expect(pruned.resolve("sticky !sticky")).toBe(twMerge("sticky !sticky"))
  })
})

describe("scanFrontierTokens", () => {
  test("captures cn/twMerge/clsx/cx/cva arguments, custom component className/class, and const maps in class-relevant files", () => {
    const tokens = scanFrontierTokens([
      {
        filePath: "src/components/Button.tsx",
        source: `
          import { cva } from "class-variance-authority"
          import { cn } from "@/lib/utils"
          const baseMap = { primary: "bg-blue-500 text-white", danger: "bg-red-500" }
          const arrClasses = ["rounded-md", "font-medium"]
          const btn = cva("inline-flex items-center", {
            variants: { size: { sm: "px-2 py-1", lg: \`px-6 \${extra}\` } },
          })
          export function Button({ active, className }: { active: boolean; className?: string }) {
            const localCls = active ? "opacity-100" : "opacity-50"
            return (
              <div className="host-div-ignored">
                <Icon className="hover:text-sky-400" />
                <UI.Card class="border-border" className={cn("gap-2", { "ring-2": active }, twMerge("m-1"), clsx("p-2"), cx("p-3"), className)}>
                  {localCls}
                </UI.Card>
              </div>
            )
          }
        `,
        hasKeptCn: true,
      },
      {
        filePath: "src/components/CardWrapper.tsx",
        source: `
          export function CardWrapper() {
            return (
              <section className="plain-host-ignored">
                <Button className="w-full sm:w-auto" />
                <UI.Badge class="text-xs" />
              </section>
            )
          }
        `,
      },
      {
        filePath: "src/server/db.ts",
        source: `
          const SQL = "SELECT flex FROM users WHERE block = 'hidden'"
          const API_URL = "https://example.com/p-4"
          const ERR = "Error: m-2 failed"
          export async function load() {
            return { SQL, API_URL, ERR }
          }
        `,
      },
      {
        filePath: "src/components/PlainHost.tsx",
        source: `
          const unused = "text-purple-500"
          export function PlainHost() {
            return <div className="bg-green-500 p-8">{unused}</div>
          }
        `,
      },
      {
        filePath: "src/lib/styles.ts",
        source: `
          export const cardStyles = { header: "border-b pb-3", body: "pt-4" }
        `,
      },
    ])

    // Captured from cva, cn, twMerge, clsx, cx
    for (const expected of [
      "inline-flex",
      "items-center",
      "px-2",
      "py-1",
      "px-6",
      "gap-2",
      "ring-2",
      "m-1",
      "p-2",
      "p-3",
    ]) {
      expect(tokens).toContain(expected)
    }

    // Captured from const initializers in kept-cn file & exported helper
    for (const expected of ["bg-blue-500", "text-white", "bg-red-500", "rounded-md", "font-medium", "opacity-100", "opacity-50", "border-b", "pb-3", "pt-4"]) {
      expect(tokens).toContain(expected)
    }

    // Captured from custom components (modifiers stripped)
    for (const expected of ["text-sky-400", "border-border", "w-full", "w-auto", "text-xs"]) {
      expect(tokens).toContain(expected)
    }

    // Ignored: plain host elements without cn(), and non-UI server strings
    for (const ignored of [
      "host-div-ignored",
      "plain-host-ignored",
      "bg-green-500",
      "p-8",
      "text-purple-500",
      "SELECT",
      "flex",
      "hidden",
      "https://example.com/p-4",
      "m-2",
    ]) {
      expect(tokens).not.toContain(ignored)
    }
  })

  test("returns sorted unique tokens and survives malformed syntax", () => {
    const tokens = scanFrontierTokens([
      { filePath: "a.tsx", source: "const x = <Card className=\"p-4 p-2 p-4\" />" },
      { filePath: "broken.tsx", source: "export function ( { {{{ " },
    ])
    expect(tokens).toEqual(["p-2", "p-4"])
  })

  test("captures specifier-exported class helper tables and returned class strings", () => {
    const tokens = scanFrontierTokens([
      {
        filePath: "src/lib/type-scale.ts",
        source: `
          const typeClasses = {
            default: {
              subtitle: "text-[length:var(--fs-subtitle,14px)] leading-[var(--lh-subtitle,20px)]",
            },
          } as const
          function typeClass(role: "subtitle") {
            return typeClasses.default[role]
          }
          function fallbackStyle(on: boolean) {
            return on ? "leading-relaxed" : "leading-tight"
          }
          export { typeClasses, typeClass, fallbackStyle }
        `,
      },
    ])
    expect(tokens).toContain("leading-[var(--lh-subtitle,20px)]")
    expect(tokens).toContain("text-[length:var(--fs-subtitle,14px)]")
    expect(tokens).toContain("leading-relaxed")
    expect(tokens).toContain("leading-tight")
  })

  test("preserves quoted and escaped arbitrary values inside brackets", () => {
    const tokens = scanFrontierTokens([
      {
        filePath: "src/components/Label.tsx",
        source: `
          export function Label() {
            return (
              <Badge
                className={\`content-['*'] before:content-[''] bg-[url('https://example.com/a.png')] content-["a"] content-['a\\\\'b']\`}
              />
            )
          }
        `,
      },
      {
        filePath: "src/lib/prose.ts",
        hasKeptCn: true,
        source: `
          const msg = "Don't match prose's quotes or a\\"b or foo\\\\bar"
          export { msg }
        `,
      },
    ])
    expect(tokens).toContain("content-['*']")
    expect(tokens).toContain("content-['']")
    expect(tokens).toContain("bg-[url('https://example.com/a.png')]")
    expect(tokens).toContain(`content-["a"]`)
    expect(tokens).toContain(`content-['a\\'b']`)
    expect(tokens).not.toContain("Don't")
    expect(tokens).not.toContain("prose's")
    expect(tokens).not.toContain(`a"b`)
    expect(tokens).not.toContain(`foo\\bar`)
  })

  test("treats files importing a local utils/cn module or matching cnModulePath as class-relevant", () => {
    const tokens = scanFrontierTokens([
      {
        filePath: "/app/src/helpers/theme.ts",
        source: `
          import { mergeClass } from "../custom/merge"
          const surface = "bg-zinc-100 border-zinc-300"
          export { surface, mergeClass }
        `,
        cnModulePath: "/app/src/custom/merge.ts",
      },
      {
        filePath: "/app/src/helpers/nav.ts",
        source: `
          import { formatLabel } from "@/lib/utils"
          const navClasses = "flex items-center gap-4"
          export { navClasses, formatLabel }
        `,
      },
      {
        filePath: "/app/src/server/unrelated.ts",
        source: `
          import { helper } from "./other"
          const raw = "should-not-appear"
          export { raw, helper }
        `,
      },
    ])
    expect(tokens).toContain("bg-zinc-100")
    expect(tokens).toContain("border-zinc-300")
    expect(tokens).toContain("flex")
    expect(tokens).toContain("items-center")
    expect(tokens).toContain("gap-4")
    expect(tokens).not.toContain("should-not-appear")
  })
})

describe("scanScopedFrontierTokens", () => {
  test("ignores folded cn() calls and unreferenced exports while following kept calls, local refs, helper modules, and caller props", () => {
    const buttonSrc = `
      import { typeClass, unusedExport } from "./type-scale"
      import { foldedOnly } from "./unused-helper"
      const foldedConst = cn("bg-emerald-500", "bg-teal-500")
      const localMap = { primary: "bg-blue-500 text-white" }
      export function FoldedOnly() {
        return <div className={cn("bg-purple-500", "bg-pink-500")}>{foldedOnly}{foldedConst}</div>
      }
      export function Button({ role = "subtitle", className = "px-3" }: { role?: "subtitle"; className?: string }) {
        return <button className={cn(localMap.primary, typeClass(role), className)} />
      }
    `
    const keptCallText = `cn(localMap.primary, typeClass(role), className)`
    const keptStart = buttonSrc.indexOf(keptCallText)
    const keptEnd = keptStart + keptCallText.length

    const callerSrc = `
      import { Button } from "./Button"
      export function Caller() {
        const dead = cn("bg-orange-500", "bg-yellow-500")
        return (
          <section>
            <Button className="w-full sm:w-auto" class="border-border" />
            <Icon className="text-rose-500" />
            {dead}
          </section>
        )
      }
    `
    const buttonLine = callerSrc.slice(0, callerSrc.indexOf("<Button")).split("\n").length

    const barrelSrc = `export { typeClass, unusedExport } from "./type-scale-impl"`
    const typeScaleImplSrc = `
      const typeClasses = {
        default: {
          subtitle: "text-[length:var(--fs-subtitle,14px)] leading-[var(--lh-subtitle,20px)]",
        },
      } as const
      function typeClass(role: "subtitle") {
        return typeClasses.default[role]
      }
      const unusedExport = "bg-slate-900"
      export { typeClasses, typeClass, unusedExport }
    `
    const unusedHelperSrc = `export const foldedOnly = "bg-cyan-500"`

    const resolverMap: Record<string, string> = {
      "./type-scale": "/app/type-scale.ts",
      "./type-scale-impl": "/app/type-scale-impl.ts",
      "./unused-helper": "/app/unused-helper.ts",
      "./Button": "/app/Button.tsx",
    }

    const tokens = scanScopedFrontierTokens({
      files: [
        { filePath: "/app/Button.tsx", source: buttonSrc, keptCallRanges: [{ start: keptStart, end: keptEnd }] },
        { filePath: "/app/Caller.tsx", source: callerSrc, propUseSiteLines: [buttonLine] },
        { filePath: "/app/type-scale.ts", source: barrelSrc },
        { filePath: "/app/type-scale-impl.ts", source: typeScaleImplSrc },
        { filePath: "/app/unused-helper.ts", source: unusedHelperSrc },
      ],
      resolveImport: (_from, spec) => resolverMap[spec] ?? null,
    })

    // Captured: kept call local map, param default, re-exported helper + return + referenced const map, caller className/class
    for (const expected of [
      "bg-blue-500",
      "text-white",
      "px-3",
      "text-[length:var(--fs-subtitle,14px)]",
      "leading-[var(--lh-subtitle,20px)]",
      "w-full",
      "w-auto",
      "border-border",
    ]) {
      expect(tokens).toContain(expected)
    }

    // Excluded: folded calls in same file & caller file, unrelated icon prop, unreferenced helper export & module
    for (const excluded of [
      "bg-emerald-500",
      "bg-teal-500",
      "bg-purple-500",
      "bg-pink-500",
      "bg-orange-500",
      "bg-yellow-500",
      "text-rose-500",
      "bg-slate-900",
      "bg-cyan-500",
    ]) {
      expect(tokens).not.toContain(excluded)
    }
  })

  test("tracks aliased/default/namespace imports for poisoned components and unattributed helpers, plus arbitrary bracket values", () => {
    const tokens = scanScopedFrontierTokens({
      files: [
        {
          filePath: "/app/Card.tsx",
          source: `export function Card({ className }: { className?: string }) { return <div className={className} /> }`,
        },
        {
          filePath: "/app/helper.ts",
          source: `export const cardVariants = (opts: { className?: string }) => opts.className ?? ""`,
        },
        {
          filePath: "/app/Page.tsx",
          source: `
            import { Card as Panel } from "./Card"
            import * as H from "./helper"
            export function Page() {
              const x = H.cardVariants({ className: "content-['*'] bg-indigo-500" })
              return (
                <>
                  <Panel className={x} {...{ className: "before:content-['']" }} />
                  <Other className="bg-amber-900" />
                </>
              )
            }
          `,
        },
      ],
      resolveImport: (_from, spec) => (spec === "./Card" ? "/app/Card.tsx" : spec === "./helper" ? "/app/helper.ts" : null),
      fallbackComponentNames: new Set(["Card"]),
      fallbackComponentTargets: new Map([["/app/Card.tsx", new Set(["Card"])]]),
      fallbackHelperNames: new Set(["cardVariants"]),
      fallbackHelperTargets: new Map([["/app/helper.ts", new Set(["cardVariants"])]]),
    })

    expect(tokens).toContain("content-['*']")
    expect(tokens).toContain("content-['']")
    expect(tokens).toContain("bg-indigo-500")
    expect(tokens).not.toContain("bg-amber-900")
  })

  test("analyzeDivergences scopes frontier scanning away from folded calls while keeping kept call tokens and helper modules", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "twmc-scoped-"))
    try {
      const twMergePath = JSON.stringify(path.resolve(import.meta.dir, "../../node_modules/tailwind-merge"))
      const files: Record<string, string> = {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { jsx: "react-jsx", module: "ESNext", moduleResolution: "Bundler", strict: true },
        }),
        "src/lib/utils.ts": `
          import { twMerge } from ${twMergePath}
          export function cn(...inputs: unknown[]) { return twMerge(...(inputs as string[])) }
        `,
        "src/lib/type-scale.ts": `
          const typeClasses = {
            default: { subtitle: "leading-[var(--lh-subtitle,20px)] text-sm" },
          } as const
          function typeClass(role: "subtitle") { return typeClasses.default[role] }
          const unusedScale = "bg-fuchsia-900"
          export { typeClasses, typeClass, unusedScale }
        `,
        "src/components/Mixed.tsx": `
          import { cn } from "../lib/utils"
          import { typeClass } from "../lib/type-scale"
          export const foldedStatic = cn("bg-lime-500", "bg-lime-700")
          export function KeptBox({ className }: { className?: string }) {
            return <div className={cn("px-2", typeClass("subtitle"), className)} />
          }
        `,
        "src/app/page.tsx": `
          import { KeptBox } from "../components/Mixed"
          export default function Page({ extra }: { extra: string }) {
            return <KeptBox className={extra} />
          }
        `,
      }
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(dir, rel)
        mkdirSync(path.dirname(full), { recursive: true })
        writeFileSync(full, content, "utf8")
      }

      const analysis = await analyzeDivergences({
        root: dir,
        cnModule: path.join(dir, "src/lib/utils.ts"),
        spans: ["src"],
      })

      expect(analysis.tokens).toContain("px-2")
      expect(analysis.tokens).toContain("leading-[var(--lh-subtitle,20px)]")
      expect(analysis.tokens).toContain("text-sm")
      expect(analysis.tokens).not.toContain("bg-fuchsia-900")
      expect(analysis.tokens).not.toContain("bg-lime-500")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("security, parity, and strict-TS regressions", () => {
  test("src/resolver/generate.ts contains no dynamic code evaluation", () => {
    const src = readFileSync(path.resolve(import.meta.dir, "../../src/resolver/generate.ts"), "utf8")
    expect(src).not.toMatch(/\bnew\s+Function\b/)
    expect(src).not.toMatch(/\beval\s*\(/)
  })

  test("createResolver matches emitted grouped JS resolver across tricky inputs", () => {
    const vocab = [
      "bg-blue-500",
      "bg-red-500",
      "bg-red-500/50",
      "flex",
      "foo",
      "p-4",
      "p-8",
      "px-2",
      "px-6",
      "size-7",
      "size-9",
      "w-10",
      "h-10",
      "content-['*']",
      "content-['']",
    ]
    const learned = pruneSingletonGroups(learnGroupClaims(vocab, cn))
    const closureResolve = createResolver(learned)
    const emittedGrouped = emitGroupedResolverSource(learned, "js")
    const groupedResolve = new Function(`${emittedGrouped}\nreturn __twmResolve;`)() as (s: string) => string

    const twMergeParityInputs = [
      "",
      "   ",
      "flex flex",
      "hover:focus:flex focus:hover:flex",
      "before:hover:flex hover:before:flex",
      "flex !flex !flex flex!",
      "p-4 px-6",
      "px-6 p-4",
      "p-4 px-6 p-8",
      "size-9 w-10 h-10 size-7",
      "bg-red-500 bg-blue-500 bg-red-500/50",
      "bg-red-500/50 bg-blue-500",
      "hover:focus:bg-red-500 focus:hover:bg-blue-500",
      "before:hover:bg-red-500 hover:before:bg-blue-500",
      "has-[>svg]:px-2 has-[>svg]:px-6",
      "[&>svg]:size-9 [&>svg]:w-10",
      "bg-red-500 !bg-blue-500 bg-blue-500!",
      "hover:!p-4 !hover:p-8",
      "before:content-['*'] before:content-['']",
      "  p-4   unknown-a   p-8   unknown-b  ",
    ]
    for (const input of twMergeParityInputs) {
      const expected = twMerge(input)
      const gotClosure = closureResolve(input)
      expect(gotClosure).toBe(groupedResolve(input))
      expect(gotClosure).toBe(expected)
    }

    // Exact-token dedup drops duplicate unknown/singleton classes identically in closure & emitted JS
    const dedupInputs = [
      ["foo foo bar", "foo bar"],
      ["foo bar foo", "bar foo"],
      ["p-4 foo p-8 foo", "p-8 foo"],
      ["hover:foo foo hover:foo", "foo hover:foo"],
      ["foo !foo foo!", "foo foo!"],
      ["before:content-['*'] before:content-['*']", "before:content-['*']"],
    ] as const
    for (const [input, expected] of dedupInputs) {
      expect(closureResolve(input)).toBe(expected)
      expect(groupedResolve(input)).toBe(expected)
    }
  })

  test("transformCnModule on createCn + existing clsx compiles under strict TypeScript", () => {
    const src =
      `import { clsx } from "clsx";\n` +
      `import { createCn } from "cn/config";\n` +
      `export const cn = createCn({});\n`
    const learned = learnGroupClaims(["px-2", "px-6", "p-4"], cn)
    const resolverSrc = emitGroupedResolverSource(learned, "ts")
    const project = new Project({
      useInMemoryFileSystem: true,
      compilerOptions: { strict: true },
    })
    project.createSourceFile(
      "/node_modules/clsx/index.d.ts",
      `export type ClassValue = string | number | boolean | null | undefined | Record<string, unknown> | ClassValue[];\n` +
        `export function clsx(...inputs: ClassValue[]): string;\n`,
    )
    const sf = project.createSourceFile("/lib/utils.ts", src, { overwrite: true })
    const out = transformCnModule(src, sf, "cn", resolverSrc, "ts")
    expect(out).not.toBeNull()
    expect(out!.code).not.toContain("__twmClsx")

    project.createSourceFile("/lib/utils.ts", out!.code, { overwrite: true })
    const diagnostics = project
      .getSourceFile("/lib/utils.ts")!
      .getPreEmitDiagnostics()
      .map((d) => d.getMessageText().toString())
    expect(diagnostics).toEqual([])
  })

  test("transformCnModule handles separate function cn(...) {} export { cn } and explicit format param", () => {
    const src =
      `import { clsx, type ClassValue } from "clsx";\n` +
      `import { twMerge } from "tailwind-merge";\n` +
      `function cn(...inputs: ClassValue[]) {\n` +
      `  return twMerge(clsx(inputs));\n` +
      `}\n` +
      `export { cn };\n`
    const learned = learnGroupClaims(["px-2", "px-6", "p-4"], cn)
    const resolverSrc = emitGroupedResolverSource(learned, "ts")
    const project = new Project({
      useInMemoryFileSystem: true,
      compilerOptions: { strict: true },
    })
    project.createSourceFile(
      "/node_modules/clsx/index.d.ts",
      `export type ClassValue = string | number | boolean | null | undefined | Record<string, unknown> | ClassValue[];\n` +
        `export function clsx(...inputs: ClassValue[]): string;\n`,
    )
    const sf = project.createSourceFile("/lib/utils.ts", src, { overwrite: true })
    const out = transformCnModule(src, sf, "cn", resolverSrc, "ts")
    expect(out).not.toBeNull()
    expect(out!.code).not.toContain("tailwind-merge")
    expect(out!.code).not.toContain("twMerge")
    expect(out!.code).toContain("return __twmResolve(clsx(inputs));")
    expect(out!.code).toContain("export { cn };")

    project.createSourceFile("/lib/utils.ts", out!.code, { overwrite: true })
    const diagnostics = project
      .getSourceFile("/lib/utils.ts")!
      .getPreEmitDiagnostics()
      .map((d) => d.getMessageText().toString())
    expect(diagnostics).toEqual([])

    // Explicit format="js" overrides TS sniffing in resolverSource
    const jsReexportSrc = `export { cn } from "cn";\n`
    const jsSf = project.createSourceFile("/lib/utils.js", jsReexportSrc, { overwrite: true })
    const jsOut = transformCnModule(jsReexportSrc, jsSf, "cn", `const __twmResolve = (s) => s; /* : string */`, "js")
    expect(jsOut).not.toBeNull()
    expect(jsOut!.code).toContain("export function cn(...inputs)")
    expect(jsOut!.code).not.toContain(": unknown[]")
  })
})