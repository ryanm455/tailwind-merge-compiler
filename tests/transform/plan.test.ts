import { describe, expect, test } from "bun:test"
import { Project } from "ts-morph"
import { analyzeFile } from "../../src/analyzer/analyze"
import { planFile, buildFoldHints, declaredNames, type FoldHints } from "../../src/transform/plan"
import { foldCalls } from "../../src/transform/fold"
import type { ObservedCall } from "../../src/divergence/analyze"
import { applyReport } from "../../src/index"
import { cn } from "../../playground/src/lib/utils"

function sourceFile(source: string, name = "x.tsx") {
  const project = new Project({ useInMemoryFileSystem: true })
  return project.createSourceFile(`/${name}`, source, { overwrite: true })
}

function plansFor(source: string, hints: FoldHints = { singleMerged: new Map<string, string>(), neverDroppedTokens: new Map<string, string[]>() }, name = "x.tsx") {
  const sf = sourceFile(source, name)
  return { sf, plans: planFile(sf, analyzeFile(sf).calls, cn, hints, declaredNames(sf)) }
}

describe("planFile", () => {
  test("passthrough collapse when the walk observed the dynamic arg always win", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("bg-gray", className) }`,
      {
        singleMerged: new Map(),
        neverDroppedTokens: new Map(),
        evidence: new Map([["/x.tsx\u00002", [{ merged: "bg-red border-2", argValues: ["bg-gray", "bg-red border-2"] }]]]),
      },
    )
    const [plan] = [...plans.values()]
    expect(plan).toEqual({ type: "passthrough", name: "className" })
  })

  test("no passthrough collapse when the merged output keeps part of the base", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("bg-gray", className) }`,
      {
        singleMerged: new Map(),
        neverDroppedTokens: new Map(),
        evidence: new Map([["/x.tsx\u00002", [{ merged: "bg-gray bg-red", argValues: ["bg-gray", "bg-red"] }]]]),
      },
    )
    expect([...plans.values()][0]).toEqual({ type: "keep" })
  })

  test("passthrough collapse needs walk evidence for the site", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("bg-gray", className) }`,
      { singleMerged: new Map(), neverDroppedTokens: new Map() },
    )
    expect([...plans.values()][0]).toEqual({ type: "keep" })
  })

  test("passthrough collapse allows a non-static arg that never varies in the walk", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn(variants(), className) }`,
      {
        singleMerged: new Map(),
        neverDroppedTokens: new Map(),
        evidence: new Map([
          [
            "/x.tsx\u00002",
            [
              { merged: "bg-red border", argValues: ["bg-gray", "bg-red border"] },
              { merged: "bg-red border", argValues: ["bg-gray", "bg-red border"] },
            ],
          ],
        ]),
      },
    )
    const [plan] = [...plans.values()]
    expect(plan).toEqual({ type: "passthrough", name: "className" })
  })

  test("no collapse when a non-static arg varies across the walk", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn(variants(), className) }`,
      {
        singleMerged: new Map(),
        neverDroppedTokens: new Map(),
        evidence: new Map([
          [
            "/x.tsx\u00002",
            [
              { merged: "bg-red", argValues: ["bg-gray", "bg-red"] },
              { merged: "bg-blue", argValues: ["bg-blue", "bg-red"] },
            ],
          ],
        ]),
      },
    )
    expect([...plans.values()][0]).toEqual({ type: "keep" })
  })

  test("no collapse when any observation is deferred or non-string", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("bg-gray", className) }`,
      {
        singleMerged: new Map(),
        neverDroppedTokens: new Map(),
        evidence: new Map([["/x.tsx\u00002", [{ merged: "bg-red", argValues: ["bg-gray", null] }]]]),
      },
    )
    expect([...plans.values()][0]).toEqual({ type: "keep" })
  })

  test("literal from a single-merged hint", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nfunction f(cond: boolean, size: string) { return cn(cond && "px-4", size) }`,
      { singleMerged: new Map([["/x.tsx\u00002", "px-4 rounded"]]) , neverDroppedTokens: new Map() },
    )
    const [plan] = [...plans.values()]
    expect(plan).toEqual({ type: "literal", value: "px-4 rounded" })
  })

  test("join for a static base + className passthrough (never-drop site)", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("min-w-0", className) }`,
      { singleMerged: new Map(), neverDroppedTokens: new Map([["/x.tsx\u00002", ["min-w-0"]]]) },
    )
    const [plan] = [...plans.values()]
    expect(plan).toEqual({ type: "join", text: `clsx("min-w-0", className)` })
  })

  test("partially-contested base emits only invariant tokens, never the full base", () => {
    const source = `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("py-4 rounded-md", className) }`
    const { sf, plans } = plansFor(source, {
      singleMerged: new Map(),
      neverDroppedTokens: new Map([["/x.tsx\u00002", ["rounded-md"]]]),
    })
    const { s } = foldCalls(source, analyzeFile(sf).calls, cn, plans)
    const emitted = s.toString()
    expect(emitted).toContain(`clsx("rounded-md", className)`)
    expect(emitted).not.toContain("py-4")
  })

  test("property access passthrough emits invariant tokens with property chain", () => {
    const source = `import { cn } from "tailwind-merge"\nfunction f(props: { className?: string }) { return cn("px-4", props.className) }`
    const { sf, plans } = plansFor(source, {
      singleMerged: new Map(),
      neverDroppedTokens: new Map([["/x.tsx\u00002", ["px-4"]]]),
    })
    const { s } = foldCalls(source, analyzeFile(sf).calls, cn, plans)
    expect(s.toString()).toContain(`clsx("px-4", props.className)`)
  })

  test("nested property access passthrough emits invariant tokens with chained property path", () => {
    const source = `import { cn } from "tailwind-merge"\nfunction f(a: { b: { className?: string } }) { return cn("py-4 rounded-md", a.b.className) }`
    const { sf, plans } = plansFor(source, {
      singleMerged: new Map(),
      neverDroppedTokens: new Map([["/x.tsx\u00002", ["rounded-md"]]]),
    })
    const { s } = foldCalls(source, analyzeFile(sf).calls, cn, plans)
    expect(s.toString()).toContain(`clsx("rounded-md", a.b.className)`)
    expect(s.toString()).not.toContain("py-4")
  })

  test("call expression in property access chain keeps the call", () => {
    const source = `import { cn } from "tailwind-merge"\nfunction f() { return cn("px-4", getProps().className) }`
    const { plans } = plansFor(source, {
      singleMerged: new Map(),
      neverDroppedTokens: new Map([["/x.tsx\u00002", ["px-4"]]]),
    })
    expect([...plans.values()][0]).toEqual({ type: "keep" })
  })

  test("cva call with dynamic variants that differ returns keep", () => {
    const source = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst badgeVariants = cva("rounded-md", { variants: { size: { sm: "text-xs", lg: "text-lg" } } })\nfunction f(size: any, className: string) { return cn(badgeVariants({ size }), className) }`
    const { plans } = plansFor(source, {
      singleMerged: new Map(),
      neverDroppedTokens: new Map([["/x.tsx\u00004", ["rounded-md"]]]),
    })
    const [plan] = [...plans.values()]
    // Dynamic cva axes + className passthrough: cvaAxes guard returns keep
    // (neverDroppedTokens cannot account for variant-specific tokens that shift per combination)
    expect(plan).toEqual({ type: "keep" })
  })

  test("conflict-free cva + passthrough lowers to clsx(...args)", () => {
    const source = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst badgeVariants = cva("rounded-md", { variants: { size: { sm: "text-xs", lg: "text-lg" } } })\nfunction f(size: any, className: string) { return cn(badgeVariants({ size }), className) }`
    const { sf, plans } = plansFor(source, {
      singleMerged: new Map(),
      neverDroppedTokens: new Map(),
      conflictFreeCalls: new Set(["/x.tsx\u00004"]),
    })
    const [plan] = [...plans.values()]
    expect(plan).toEqual({ type: "join", text: "clsx(badgeVariants({ size }), className)" })
    const result = applyReport(source, sf, analyzeFile(sf), cn, plans)
    expect(result.code).toContain('import { clsx } from "clsx"')
    expect(result.code).toContain("clsx(badgeVariants({ size }), className)")
    expect(result.importsElided).toBe(true)
  })

  test("conflict-free cva + safe cond + passthrough reuses existing clsx alias", () => {
    const source = `import { clsx as cx } from "clsx"\nimport { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst badgeVariants = cva("rounded-md", { variants: { size: { sm: "text-xs", lg: "text-lg" } } })\nfunction f(size: any, active: boolean, className: string) { return cn(badgeVariants({ size }), active && "ring-1", className) }`
    const { plans } = plansFor(source, {
      singleMerged: new Map(),
      neverDroppedTokens: new Map(),
      conflictFreeCalls: new Set(["/x.tsx\u00005"]),
    })
    expect([...plans.values()][0]).toEqual({
      type: "join",
      text: 'cx(badgeVariants({ size }), active && "ring-1", className)',
    })
  })

  test("conflicting cva + passthrough stays keep when not in conflictFreeCalls", () => {
    const source = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst badgeVariants = cva("rounded-md px-2", { variants: { size: { sm: "text-xs", lg: "text-lg" } } })\nfunction f(size: any, className: string) { return cn(badgeVariants({ size }), className) }`
    const obs: ObservedCall[] = [
      { at: "f", file: "/x.tsx", line: 4, raw: "rounded-md px-2 text-xs px-4", merged: "rounded-md text-xs px-4", dropped: ["px-2"], winners: ["px-4"], argValues: ["rounded-md px-2 text-xs", "px-4"] },
      { at: "f", file: "/x.tsx", line: 4, raw: "rounded-md px-2 text-lg mt-2", merged: "rounded-md px-2 text-lg mt-2", dropped: [], winners: [], argValues: ["rounded-md px-2 text-lg", "mt-2"] },
    ]
    const hints = buildFoldHints(obs, new Map(), new Map(), cn, new Set(["/x.tsx#f"]))
    expect(hints.conflictFreeCalls?.has("/x.tsx\u00004")).toBe(false)
    const { plans } = plansFor(source, hints)
    expect([...plans.values()][0]).toEqual({ type: "keep" })
  })

  test("partial static-prefix folding rewrites kept call and preserves cn import", () => {
    const source = `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("px-2 py-1", "px-4", className) }`
    const { sf, plans } = plansFor(source)
    expect([...plans.values()][0]).toEqual({
      type: "keep",
      rewritten: 'cn("py-1 px-4", className)',
    })
    const result = applyReport(source, sf, analyzeFile(sf), cn, plans)
    expect(result.code).toBe(
      `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("py-1 px-4", className) }`,
    )
    expect(result.importsElided).toBe(false)
  })

  test("partial folding resolves internal conflicts in a single static arg", () => {
    const source = `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("p-2 p-4", className) }`
    const { sf, plans } = plansFor(source)
    expect([...plans.values()][0]).toEqual({
      type: "keep",
      rewritten: 'cn("p-4", className)',
    })
    const { s } = foldCalls(source, analyzeFile(sf).calls, cn, plans)
    expect(s.toString()).toContain('cn("p-4", className)')
  })

  test("partial folding preserves argument order around dynamic middle args", () => {
    const source = `import { cn } from "tailwind-merge"\nfunction f(dyn: string) { return cn("p-2", "p-4", dyn, "m-1", "m-2") }`
    const { sf, plans } = plansFor(source)
    expect([...plans.values()][0]).toEqual({
      type: "keep",
      rewritten: 'cn("p-4", dyn, "m-2")',
    })
    const { s } = foldCalls(source, analyzeFile(sf).calls, cn, plans)
    expect(s.toString()).toContain('cn("p-4", dyn, "m-2")')
  })

  test("partial folding skips non-transitive drops before dynamic args but folds trailing runs", () => {
    const leading = `import { cn } from "tailwind-merge"\nfunction f(dyn: string) { return cn("overflow-x-auto", "overflow-hidden", dyn) }`
    expect([...plansFor(leading).plans.values()][0]).toEqual({ type: "keep" })

    const trailing = `import { cn } from "tailwind-merge"\nfunction f(dyn: string) { return cn(dyn, "overflow-x-auto", "overflow-hidden") }`
    expect([...plansFor(trailing).plans.values()][0]).toEqual({
      type: "keep",
      rewritten: 'cn(dyn, "overflow-hidden")',
    })
  })

  test("partial folding drops empty collapsed static runs when dynamic args remain", () => {
    const source = `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("", "", className) }`
    expect([...plansFor(source).plans.values()][0]).toEqual({
      type: "keep",
      rewritten: "cn(className)",
    })
  })

  test("cva call with dynamic variants (no className) emits conditional — source-based, fires in poisoned components", () => {
    const source = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst v = cva("rounded-md text-sm", { variants: { size: { sm: "px-2 py-0.5", lg: "px-4 py-2" } } })\nfunction f(size: any) { return cn(v({ size })) }`
    const { plans } = plansFor(source, {
      singleMerged: new Map(),
      neverDroppedTokens: new Map(),
    })
    const [plan] = [...plans.values()]
    // Sound without resolvability gate — derived from source enumeration only
    expect(plan.type).toBe("conditional")
    expect(plan).toHaveProperty("text")
  })

  test("cva call with all-static props (no dynamic axes, no className) emits literal — source-based", () => {
    const source = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst v = cva("rounded-md", { variants: { size: { sm: "text-xs", lg: "text-lg" } }, defaultVariants: { size: "sm" } })\nfunction f() { return cn(v({ size: "sm" })) }`
    const { plans } = plansFor(source, {
      singleMerged: new Map(),
      neverDroppedTokens: new Map(),
    })
    const [plan] = [...plans.values()]
    // Sound without resolvability gate — all static, derived from source
    expect(plan).toEqual({ type: "literal", value: "rounded-md text-xs" })
  })

  test("cva call exceeding 8 combinations returns keep", () => {
    const source = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst v = cva("base", { variants: { a: { 1: "a1", 2: "a2", 3: "a3" }, b: { 1: "b1", 2: "b2", 3: "b3" } } })\nfunction f(a: any, b: any, className: string) { return cn(v({ a, b }), className) }`
    const { plans } = plansFor(source, {
      singleMerged: new Map(),
      neverDroppedTokens: new Map([["/x.tsx\u00004", ["base"]]]),
    })
    expect([...plans.values()][0]).toEqual({ type: "keep" })
  })

  test("cva call whose variant combinations all produce identical merge emits literal", () => {
    const source = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst v = cva("p-4", { variants: { size: { sm: "p-4", lg: "p-4" } } })\nfunction f(size: any) { return cn("font-bold", v({ size })) }`
    const { plans } = plansFor(source, {
      singleMerged: new Map(),
      neverDroppedTokens: new Map(),
    })
    expect([...plans.values()][0]).toEqual({ type: "literal", value: "font-bold p-4" })
  })

  test("conflicting && folds to a conditional plan", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nfunction f(on: boolean) { return cn("py-4", on && "py-8") }`,
      { singleMerged: new Map(), neverDroppedTokens: new Map() },
    )
    const [plan] = [...plans.values()]
    expect(plan).toEqual({ type: "conditional", text: 'on ? "py-8" : "py-4"' })
  })

  test("conflicting ternary folds to a conditional plan", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nfunction f(on: boolean) { return cn("py-4", on ? "py-8" : "py-2") }`,
      { singleMerged: new Map(), neverDroppedTokens: new Map() },
    )
    const [plan] = [...plans.values()]
    expect(plan).toEqual({ type: "conditional", text: 'on ? "py-8" : "py-2"' })
  })

  test("two-key object (4 outcomes) folds to a nested conditional plan", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nfunction f(on: boolean, isError: boolean) { return cn("py-4", { "py-8": on, "text-red": isError }) }`,
      { singleMerged: new Map(), neverDroppedTokens: new Map() },
    )
    const [plan] = [...plans.values()]
    expect(plan).toEqual({
      type: "conditional",
      text: 'on ? (isError ? "py-8 text-red" : "py-8") : (isError ? "py-4 text-red" : "py-4")',
    })
  })

  test("nine-key object (must return keep) exceeds outcome cap", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nfunction f(p: any) { return cn("py-4", { "c1": p.a, "c2": p.b, "c3": p.c, "c4": p.d, "c5": p.e, "c6": p.f, "c7": p.g, "c8": p.h, "c9": p.i }) }`,
      { singleMerged: new Map(), neverDroppedTokens: new Map() },
    )
    expect([...plans.values()][0]).toEqual({ type: "keep" })
  })

  test("call-expression condition (must return keep)", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nfunction f() { return cn("py-4", getCondition() && "py-8") }`,
      { singleMerged: new Map(), neverDroppedTokens: new Map() },
    )
    expect([...plans.values()][0]).toEqual({ type: "keep" })
  })

  test("every branch value in conditional plan is a plain string literal", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nfunction f(a: boolean, b: boolean) { return cn("px-4", { "text-sm": a, "font-bold": b }) }`,
      { singleMerged: new Map(), neverDroppedTokens: new Map() },
    )
    const plan = [...plans.values()][0] as { type: "conditional"; text: string }
    expect(plan.type).toBe("conditional")
    // Match all string literal tokens in the ternary expression
    const stringLiterals = plan.text.match(/"[^"]*"/g)
    expect(stringLiterals).not.toBeNull()
    expect(stringLiterals!.length).toBe(4)
    for (const lit of stringLiterals!) {
      expect(typeof JSON.parse(lit)).toBe("string")
    }
  })

  test("static base + one static lookup object folds to a table", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nconst sizes = { sm: "size-8", lg: "size-12" }\nfunction f(size: string) { return cn("rounded-full", sizes[size]) }`,
      { singleMerged: new Map(), neverDroppedTokens: new Map() },
    )
    const [plan] = [...plans.values()]
    expect(plan).toEqual({ type: "table", id: "__twmTab0", key: "size", fallback: "rounded-full", table: { sm: "rounded-full size-8", lg: "rounded-full size-12" } })
  })

  test("a dynamic argument that is a call keeps the call", () => {
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nfunction f() { return cn(variants({ a: 1 })) }`,
      { singleMerged: new Map(), neverDroppedTokens: new Map() },
    )
    expect([...plans.values()][0]).toEqual({ type: "keep" })
  })
})

describe("foldCalls with plans", () => {
  test("conditional replacement splices the call to conditional expression without helper or cn", () => {
    const source = `import { cn } from "tailwind-merge"\nfunction f(on: boolean) { return cn("py-4", on && "py-8") }`
    const { sf, plans } = plansFor(source, { singleMerged: new Map(), neverDroppedTokens: new Map() })
    const { s, prepend } = foldCalls(source, analyzeFile(sf).calls, cn, plans)
    expect(s.toString()).toBe(`import { cn } from "tailwind-merge"\nfunction f(on: boolean) { return on ? "py-8" : "py-4" }`)
    expect(prepend).toBe("")
    expect(s.toString()).not.toContain('cn("py-4"')
  })

  test("two-key object conditional replacement removes cn at that site", () => {
    const source = `import { cn } from "tailwind-merge"\nfunction f(on: boolean, isError: boolean) { return cn("py-4", { "py-8": on, "text-red": isError }) }`
    const { sf, plans } = plansFor(source, { singleMerged: new Map(), neverDroppedTokens: new Map() })
    const { s, prepend } = foldCalls(source, analyzeFile(sf).calls, cn, plans)
    expect(s.toString()).toBe(`import { cn } from "tailwind-merge"\nfunction f(on: boolean, isError: boolean) { return on ? (isError ? "py-8 text-red" : "py-8") : (isError ? "py-4 text-red" : "py-4") }`)
    expect(prepend).toBe("")
    expect(s.toString()).not.toContain('cn("py-4"')
  })

  test("passthrough replacement splices the call to the bare identifier", () => {
    const source = `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("bg-gray", className) }`
    const { sf, plans } = plansFor(source, {
      singleMerged: new Map(),
      neverDroppedTokens: new Map(),
      evidence: new Map([["/x.tsx\u00002", [{ merged: "bg-red", argValues: ["bg-gray", "bg-red"] }]]]),
    })
    const { s, prepend } = foldCalls(source, analyzeFile(sf).calls, cn, plans)
    expect(s.toString()).toBe(source.replace('cn("bg-gray", className)', "className"))
    expect(prepend).toBe("")
  })

  test("join replacement splices the call to clsx without helper prepend", () => {
    const source = `import { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("min-w-0", className) }`
    const { sf, plans } = plansFor(source, { singleMerged: new Map(), neverDroppedTokens: new Map([["/x.tsx\u00002", ["min-w-0"]]]) })
    const { s, prepend } = foldCalls(source, analyzeFile(sf).calls, cn, plans)
    expect(s.toString()).toBe(source.replace('cn("min-w-0", className)', `clsx("min-w-0", className)`))
    expect(prepend).toBe("")
  })

  test("table replacement injects the const and indexes it", () => {
    const source = `import { cn } from "tailwind-merge"\nconst sizes = { sm: "size-8", lg: "size-12" }\nfunction f(size: string) { return cn("rounded-full", sizes[size]) }`
    const { plans } = plansFor(source)
    const { s, prepend } = foldCalls(source, analyzeFile(sourceFile(source)).calls, cn, plans)
    expect(s.toString()).toContain(`Object.hasOwn(__twmTab0, size) ? __twmTab0[size] : "rounded-full"`)
    expect(prepend).toContain(`const __twmTab0 = {`)
  })
})

describe("soundness regressions", () => {
  test("resolveCvaCall bails when cva is not imported from class-variance-authority", () => {
    const source = `import { cva } from "./local-cva"\nimport { cn } from "tailwind-merge"\nconst v = cva("rounded-md", { variants: { size: { sm: "text-xs" } } })\nfunction f(size: any) { return cn(v({ size })) }`
    expect([...plansFor(source).plans.values()][0]).toEqual({ type: "keep" })
  })

  test("resolveCvaCall bails on compoundVariants", () => {
    const source = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst v = cva("rounded-md", { variants: { size: { sm: "text-xs", lg: "text-lg" } }, compoundVariants: [{ size: "sm", class: "font-bold" }] })\nfunction f(size: any) { return cn(v({ size })) }`
    expect([...plansFor(source).plans.values()][0]).toEqual({ type: "keep" })
  })

  test("resolveCvaCall bails on spread or unknown invocation props", () => {
    const withSpread = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst v = cva("rounded-md", { variants: { size: { sm: "text-xs" } } })\nfunction f(props: any) { return cn(v({ ...props })) }`
    expect([...plansFor(withSpread).plans.values()][0]).toEqual({ type: "keep" })

    const withExtra = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst v = cva("rounded-md", { variants: { size: { sm: "text-xs" } } })\nfunction f(size: any) { return cn(v({ size, unknownProp: "x" })) }`
    expect([...plansFor(withExtra).plans.values()][0]).toEqual({ type: "keep" })
  })

  test("resolveCvaCall handles class prop identically to className and bails when both are present", () => {
    const withClass = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst v = cva("px-4", { variants: { size: { sm: "text-xs" } } })\nfunction f() { return cn(v({ size: "sm", class: "px-8" })) }`
    expect([...plansFor(withClass).plans.values()][0]).toEqual({ type: "literal", value: "text-xs px-8" })

    const withBoth = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst v = cva("px-4", { variants: { size: { sm: "text-xs" } } })\nfunction f() { return cn(v({ size: "sm", class: "px-8", className: "py-2" })) }`
    expect([...plansFor(withBoth).plans.values()][0]).toEqual({ type: "keep" })
  })

  test("resolveCvaCall unquotes quoted variant option and defaultVariants keys", () => {
    const source = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst v = cva("rounded", { variants: { size: { "2xl": "text-2xl", sm: "text-sm" } }, defaultVariants: { size: "2xl" } })\nfunction f(size: any) { return cn(v({ size })) }`
    const [plan] = [...plansFor(source).plans.values()]
    expect(plan).toEqual({ type: "conditional", text: 'size === "sm" ? "rounded text-sm" : "rounded text-2xl"' })

    const noDefault = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst v = cva("rounded", { variants: { size: { "2xl": "text-2xl", sm: "text-sm" } } })\nfunction f(size: any) { return cn(v({ size })) }`
    const [plan2] = [...plansFor(noDefault).plans.values()]
    expect(plan2).toEqual({
      type: "conditional",
      text: 'size === "2xl" ? "rounded text-2xl" : (size === "sm" ? "rounded text-sm" : "rounded")',
    })
  })

  test("resolveCvaCall bails on boolean variant keys, boolean defaultVariants, and null prop values", () => {
    const boolKey = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst v = cva("btn", { variants: { disabled: { true: "opacity-50", false: "opacity-100" } } })\nfunction f(disabled: boolean) { return cn(v({ disabled })) }`
    expect([...plansFor(boolKey).plans.values()][0]).toEqual({ type: "keep" })

    const boolDefault = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst v = cva("btn", { variants: { disabled: { on: "opacity-50" } }, defaultVariants: { disabled: true } })\nfunction f(disabled: any) { return cn(v({ disabled })) }`
    expect([...plansFor(boolDefault).plans.values()][0]).toEqual({ type: "keep" })

    const nullProp = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst v = cva("btn", { variants: { size: { sm: "text-xs" } }, defaultVariants: { size: "sm" } })\nfunction f() { return cn(v({ size: null })) }`
    expect([...plansFor(nullProp).plans.values()][0]).toEqual({ type: "keep" })
  })

  test("planObjectLiteral treats empty string, 0, and null as falsy", () => {
    const emptyStr = `import { cn } from "tailwind-merge"\nfunction f(on: boolean) { return cn({ "bg-red-500": "" }, on && "px-2") }`
    expect([...plansFor(emptyStr).plans.values()][0]).toEqual({ type: "conditional", text: 'on ? "px-2" : ""' })

    const zero = `import { cn } from "tailwind-merge"\nfunction f(on: boolean) { return cn({ "bg-red-500": 0 }, on && "px-2") }`
    expect([...plansFor(zero).plans.values()][0]).toEqual({ type: "conditional", text: 'on ? "px-2" : ""' })

    const nil = `import { cn } from "tailwind-merge"\nfunction f(on: boolean) { return cn({ "bg-red-500": null }, on && "px-2") }`
    expect([...plansFor(nil).plans.values()][0]).toEqual({ type: "conditional", text: 'on ? "px-2" : ""' })
  })

  test("isSafeCondition rejects sequence, arrow, function, and conditional expressions", () => {
    const seq = `import { cn } from "tailwind-merge"\nfunction f(a: boolean, b: boolean) { return cn("px-2", (a, b) && "px-4") }`
    expect([...plansFor(seq).plans.values()][0]).toEqual({ type: "keep" })

    const arrow = `import { cn } from "tailwind-merge"\nfunction f() { return cn("px-2", (() => true) && "px-4") }`
    expect([...plansFor(arrow).plans.values()][0]).toEqual({ type: "keep" })

    const fnExpr = `import { cn } from "tailwind-merge"\nfunction f() { return cn("px-2", (function () { return true }) && "px-4") }`
    expect([...plansFor(fnExpr).plans.values()][0]).toEqual({ type: "keep" })

    const nestedTernary = `import { cn } from "tailwind-merge"\nfunction f(a: boolean, b: boolean, c: boolean) { return cn("px-2", (a ? b : c) && "px-4") }`
    expect([...plansFor(nestedTernary).plans.values()][0]).toEqual({ type: "keep" })
  })

  test("buildCombinedTernary parenthesizes non-atomic conditions and cva prop expressions", () => {
    const orCond = `import { cn } from "tailwind-merge"\nfunction f(a: boolean, b: boolean) { return cn("py-4", (a || b) && "py-8") }`
    const orCondRaw = `import { cn } from "tailwind-merge"\nfunction f(a: boolean, b: boolean) { return cn("py-4", a || b && "py-8") }`
    expect([...plansFor(orCond).plans.values()][0]).toEqual({ type: "conditional", text: '(a || b) ? "py-8" : "py-4"' })
    // Verify raw `a || b && "py-8"` is parsed by JS as `a || (b && "py-8")` -> kept safely
    expect([...plansFor(orCondRaw).plans.values()][0]).toEqual({ type: "keep" })

    const orObj = `import { cn } from "tailwind-merge"\nfunction f(a: boolean, b: boolean) { return cn("py-4", { "py-8": a || b }) }`
    expect([...plansFor(orObj).plans.values()][0]).toEqual({ type: "conditional", text: '(a || b) ? "py-8" : "py-4"' })

    const cvaExpr = `import { cva } from "class-variance-authority"\nimport { cn } from "tailwind-merge"\nconst v = cva("rounded", { variants: { size: { sm: "text-xs" } } })\nfunction f(size: string | undefined) { return cn(v({ size: size ?? "sm" })) }`
    expect([...plansFor(cvaExpr).plans.values()][0]).toEqual({
      type: "conditional",
      text: '(size ?? "sm") === "sm" ? "rounded text-xs" : "rounded"',
    })
  })

  test("buildCombinedTernary returns literal even when class text contains ' ? '", () => {
    const source = `import { cn } from "tailwind-merge"\nfunction f(on: boolean) { return cn("foo ? bar", "p-4", on && "p-4") }`
    expect([...plansFor(source).plans.values()][0]).toEqual({
      type: "literal",
      value: "foo ? bar p-4",
    })
  })
})

describe("buildFoldHints", () => {
  test("single-merged sites fold to a literal; duplicated outputs do not", () => {
    const obs = [
      { at: "A", file: "/a.tsx", line: 1, raw: "x", merged: "px-4", dropped: [], winners: [], argValues: ["px-4"] },
      { at: "A", file: "/a.tsx", line: 1, raw: "y", merged: "px-4", dropped: [], winners: [], argValues: ["px-4"] },
      { at: "B", file: "/b.tsx", line: 2, raw: "z", merged: "px-4", dropped: [], winners: [], argValues: ["p-4", "px-4"] },
      { at: "B", file: "/b.tsx", line: 2, raw: "w", merged: "py-4", dropped: [], winners: [], argValues: ["p-4", "py-4"] },
    ]
    const hints = buildFoldHints(obs, new Map(), new Map())
    expect(hints.singleMerged.get("/a.tsx\u00001")).toBe("px-4")
    expect(hints.singleMerged.has("/b.tsx\u00002")).toBe(false)
    expect(hints.neverDroppedTokens.get("/b.tsx\u00002")).toEqual([])
  })

  test("a dynamic site is never a literal candidate", () => {
    const obs = [
      { at: "A", file: "/a.tsx", line: 1, raw: "x", merged: "px-4", dropped: [], winners: [] },
    ]
    const hints = buildFoldHints(obs, new Map([["/a.tsx\u00001", 1]]), new Map([["/a.tsx\u00001", 1]]))
    expect(hints.singleMerged.has("/a.tsx\u00001")).toBe(false)
  })

  test("evidence is populated and dropped for deferred sites", () => {
    const obs = [
      { at: "A", file: "/a.tsx", line: 1, raw: "bg-gray bg-red", merged: "bg-red", dropped: ["bg-gray"], winners: ["bg-red"], argValues: ["bg-gray", "bg-red"] },
      { at: "B", file: "/b.tsx", line: 2, raw: "x", merged: "px-4", dropped: [], winners: [] },
    ]
    const hints = buildFoldHints(obs, new Map(), new Map([["/b.tsx\u00002", 1]]))
    expect(hints.evidence?.get("/a.tsx\u00001")).toEqual([{ merged: "bg-red", argValues: ["bg-gray", "bg-red"] }])
    expect(hints.evidence?.has("/b.tsx\u00002")).toBe(false)
  })

  test("synthetic root deferral vetoes singleMerged but admits neverDroppedTokens", () => {
    const obs = [
      { at: "Child", file: "/child.tsx", line: 2, raw: "p-4 rounded-md p-8", merged: "rounded-md p-8", dropped: ["p-4"], winners: ["p-8"], argValues: ["p-4 rounded-md", "p-8"] },
    ]
    // dynamicByCall has the site (from synthetic root eval), but dynamicFromCall does NOT
    const hints = buildFoldHints(obs, new Map([["/child.tsx\u00002", 1]]), new Map())
    expect(hints.singleMerged.has("/child.tsx\u00002")).toBe(false)
    expect(hints.neverDroppedTokens.get("/child.tsx\u00002")).toEqual(["rounded-md"])
  })

  test("a site whose only evaluation is synthetic root produces no observations and is never admitted", () => {
    // Unrendered component deferred at root -> 0 observations in allObservations
    const obs: ObservedCall[] = []
    const hints = buildFoldHints(obs, new Map([["/unrendered.tsx\u00002", 1]]), new Map())
    expect(hints.singleMerged.has("/unrendered.tsx\u00002")).toBe(false)
    expect(hints.neverDroppedTokens.has("/unrendered.tsx\u00002")).toBe(false)

    // When planning, the call site stays kept
    const { plans } = plansFor(
      `import { cn } from "tailwind-merge"\nexport const Unrendered = ({ className }: { className?: string }) => <div className={cn("p-4", className)} />`,
      hints,
      "unrendered.tsx",
    )
    expect([...plans.values()][0]).toEqual({ type: "keep" })
  })

  test("conflictFreeCalls admits resolvable conflict-free multi-arg sites and rejects conflicts/deferred/unresolvable", () => {
    const obs: ObservedCall[] = [
      // Resolvable, varying first arg (like cva), zero conflicts
      { at: "Card", file: "/card.tsx", line: 3, raw: "rounded-md text-xs mt-2", merged: "rounded-md text-xs mt-2", dropped: [], winners: [], argValues: ["rounded-md text-xs", "mt-2"] },
      { at: "Card", file: "/card.tsx", line: 3, raw: "rounded-md text-lg flex", merged: "rounded-md text-lg flex", dropped: [], winners: [], argValues: ["rounded-md text-lg", "flex"] },
      // Resolvable, but one observation drops a class
      { at: "Card", file: "/card.tsx", line: 4, raw: "p-4 p-2", merged: "p-2", dropped: ["p-4"], winners: ["p-2"], argValues: ["p-4", "p-2"] },
      // Resolvable, but single arg (< 2)
      { at: "Card", file: "/card.tsx", line: 5, raw: "px-2", merged: "px-2", dropped: [], winners: [], argValues: ["px-2"] },
      // Resolvable, but deferred from call site
      { at: "Card", file: "/card.tsx", line: 6, raw: "flex gap-2", merged: "flex gap-2", dropped: [], winners: [], argValues: ["flex", "gap-2"] },
      // Unresolvable / poisoned component
      { at: "Poisoned", file: "/p.tsx", line: 2, raw: "flex gap-2", merged: "flex gap-2", dropped: [], winners: [], argValues: ["flex", "gap-2"] },
    ]
    const hints = buildFoldHints(
      obs,
      new Map(),
      new Map([["/card.tsx\u00006", 1]]),
      cn,
      new Set(["/card.tsx#Card"]),
    )
    expect(hints.conflictFreeCalls?.has("/card.tsx\u00003")).toBe(true)
    expect(hints.conflictFreeCalls?.has("/card.tsx\u00004")).toBe(false)
    expect(hints.conflictFreeCalls?.has("/card.tsx\u00005")).toBe(false)
    expect(hints.conflictFreeCalls?.has("/card.tsx\u00006")).toBe(false)
    expect(hints.conflictFreeCalls?.has("/p.tsx\u00002")).toBe(false)
  })
})

describe("applyReport with plans", () => {
  test("inserts clsx import after a leading 'use client' directive", () => {
    const source = `"use client"\nimport { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("min-w-0", className) }`
    const { plans } = plansFor(source, { singleMerged: new Map(), neverDroppedTokens: new Map([["/x.tsx\u00003", ["min-w-0"]]]) })
    const result = applyReport(source, sourceFile(source), analyzeFile(sourceFile(source)), cn, plans)
    expect(result.code.startsWith('"use client"\n')).toBe(true)
    expect(result.code).toContain('import { clsx } from "clsx"')
    expect(result.code).toContain('clsx("min-w-0", className)')
    expect(result.code).not.toContain("tailwind-merge")
    expect(result.code).not.toContain("__twmJoin")
    expect(result.importsElided).toBe(true)
  })

  test("reuses existing clsx import alias when present", () => {
    const source = `import { clsx as cx } from "clsx"\nimport { cn } from "tailwind-merge"\nfunction f(className: string) { return cn("min-w-0", className) }`
    const { plans } = plansFor(source, { singleMerged: new Map(), neverDroppedTokens: new Map([["/x.tsx\u00003", ["min-w-0"]]]) })
    const result = applyReport(source, sourceFile(source), analyzeFile(sourceFile(source)), cn, plans)
    expect(result.code).toContain('cx("min-w-0", className)')
    expect(result.code).not.toContain('import { clsx } from "clsx"')
    expect(result.code).toContain('import { clsx as cx } from "clsx"')
  })
})