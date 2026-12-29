import { describe, expect, test } from "bun:test"
import { Project } from "ts-morph"
import { analyzeFile } from "../../src/analyzer/analyze"
import { foldCalls, compiledRanges } from "../../src/transform/fold"
import type { CompilePlan } from "../../src/transform/plan"
import { cn } from "../../playground/src/lib/utils"

function fold(source: string): string {
  const project = new Project({ useInMemoryFileSystem: true })
  const sf = project.createSourceFile("/x.tsx", source, { overwrite: true })
  return foldCalls(source, analyzeFile(sf).calls, cn).s.toString()
}

describe("foldCalls", () => {
  test("replaces an all-static call with its merged literal", () => {
    expect(fold(`import { cn } from "tailwind-merge"\nconst a = cn("px-4", "px-6")\n`)).toBe(
      `import { cn } from "tailwind-merge"\nconst a = "px-6"\n`,
    )
  })

  test("leaves dynamic calls untouched", () => {
    const src = `import { cn } from "tailwind-merge"\nfunction f(x: string) { return cn("px-4", x) }\n`
    expect(fold(src)).toBe(src)
  })

  test("conditionally-toggled object keys are never folded (runtime decides)", () => {
    const src = `import { cn } from "tailwind-merge"\nfunction f(variable: boolean) { return cn("pt-10", { "pt-4": variable }) }\n`
    expect(fold(src)).toBe(src)
  })

  test("merges conflicts the way tailwind-merge would", () => {
    expect(fold(`import { cn } from "tailwind-merge"\nconst a = cn("size-9", "size-7")\n`)).toBe(
      `import { cn } from "tailwind-merge"\nconst a = "size-7"\n`,
    )
  })

  test("does not fold a file-local function named cn", () => {
    const src = `function cn(...x: string[]) { return x.join(" ") }\nconst a = cn("px-4", "px-6")\n`
    expect(fold(src)).toBe(src)
  })

  test("keeps surrounding code intact across multiple calls", () => {
    const src = [
      `import { cn } from "tailwind-merge"`,
      `export const combo = cn("px-4", "px-6")`,
      `export function g() { return cn("border", "border-2") }`,
      ``,
    ].join("\n")
    expect(fold(src)).toBe(
      [
        `import { cn } from "tailwind-merge"`,
        `export const combo = "px-6"`,
        `export function g() { return "border-2" }`,
        ``,
      ].join("\n"),
    )
  })

  test("rewrites a keep plan with rewritten text without marking it compiled for import elision", () => {
    const src = `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("px-2 py-1", "px-4", className) }\n`
    const project = new Project({ useInMemoryFileSystem: true })
    const sf = project.createSourceFile("/x.tsx", src, { overwrite: true })
    const { calls } = analyzeFile(sf)
    const plans = new Map<number, CompilePlan>([
      [calls[0].start, { type: "keep", rewritten: 'cn("py-1 px-4", className)' }],
    ])
    expect(foldCalls(src, calls, cn, plans).s.toString()).toBe(
      `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("py-1 px-4", className) }\n`,
    )
    expect(compiledRanges(calls, plans).size).toBe(0)
  })

  test("table lookup guards prototype keys with Object.hasOwn", () => {
    const src = `import { cn } from "tailwind-merge"\nconst sizes = { sm: "size-8" }\nfunction f(size: string) { return cn("rounded-full", sizes[size]) }\n`
    const project = new Project({ useInMemoryFileSystem: true })
    const sf = project.createSourceFile("/x.tsx", src, { overwrite: true })
    const { calls } = analyzeFile(sf)
    const plans = new Map<number, CompilePlan>([
      [calls[0].start, { type: "table", id: "__twmTab0", key: "size", table: { sm: "rounded-full size-8" }, fallback: "rounded-full" }],
    ])
    const { s, prepend } = foldCalls(src, calls, cn, plans)
    const emitted = s.toString()
    expect(emitted).toContain('Object.hasOwn(__twmTab0, size) ? __twmTab0[size] : "rounded-full"')
    const evalFn = new Function(`${prepend}; return (size) => Object.hasOwn(__twmTab0, size) ? __twmTab0[size] : "rounded-full"`)()
    expect(evalFn("sm")).toBe("rounded-full size-8")
    expect(evalFn("toString")).toBe("rounded-full")
    expect(evalFn("__proto__")).toBe("rounded-full")
    expect(evalFn("constructor")).toBe("rounded-full")
  })
})
