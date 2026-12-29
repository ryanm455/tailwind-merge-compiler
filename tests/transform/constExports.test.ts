import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Project } from "ts-morph"
import { analyzeFile } from "../../src/analyzer/analyze"
import { DivergenceProgram } from "../../src/divergence/analyze"
import { applyReport } from "../../src/index"
import { declaredNames, planFile, type FoldHints } from "../../src/transform/plan"
import { cn } from "../../playground/src/lib/utils"

const EMPTY_HINTS: FoldHints = { singleMerged: new Map(), neverDroppedTokens: new Map() }

function makeProject(files: Record<string, string>) {
  const project = new Project({ useInMemoryFileSystem: true })
  for (const [name, content] of Object.entries(files)) {
    project.createSourceFile(name.startsWith("/") ? name : `/${name}`, content, { overwrite: true })
  }
  return project
}

function compile(files: Record<string, string>, entry = "/comp.tsx", hints: FoldHints = EMPTY_HINTS) {
  const project = makeProject(files)
  const sf = project.getSourceFileOrThrow(entry)
  const source = sf.getFullText()
  const report = analyzeFile(sf)
  const plans = planFile(sf, report.calls, cn, hints, declaredNames(sf))
  const result = applyReport(source, sf, report, cn, plans)
  return { code: result.code, importsElided: result.importsElided, plans: [...plans.values()] }
}

const TOKENS = `
export const fieldTouchClass = "min-h-11 px-2"
export const emptyClass = ""

const exportedLater = "text-sm font-medium"
export { exportedLater, exportedLater as renamedLater }

export const roundedShape = ({
  item: "rounded-lg",
  container: "rounded-xl",
} satisfies Record<string, string>) as const

const typeClasses = {
  default: { body: "text-sm leading-5", title: "text-base font-semibold" },
  compact: { body: "text-xs leading-4", title: "text-sm font-medium" },
} as const
export { typeClasses }

function typeClass(role: "body" | "title", variant: "default" | "compact" = "default") {
  return typeClasses[variant][role]
}
export { typeClass }

export const arrowTypeClass = (role: "body" | "title", variant: "default" | "compact" = "default") =>
  typeClasses[variant][role]

export const blockArrowClass = (role: "body" | "title", variant: "default" | "compact" = "default") => {
  return typeClasses[variant][role]
}
`

describe("imported const string, record, and pure-lookup helper folding", () => {
  test("folds imported export const string and export { x } / aliased string", () => {
    const out = compile({
      "/tokens.ts": TOKENS,
      "/comp.tsx": `
import { cn } from "tailwind-merge"
import { fieldTouchClass, exportedLater, renamedLater } from "./tokens"
export function A() { return cn(fieldTouchClass, "px-4") }
export function B() { return cn(exportedLater, "text-lg") }
export function C() { return cn(renamedLater, "font-bold") }
`,
    })
    expect(out.plans).toEqual([
      { type: "literal", value: "min-h-11 px-4" },
      { type: "literal", value: "font-medium text-lg" },
      { type: "literal", value: "text-sm font-bold" },
    ])
    expect(out.importsElided).toBe(true)
    expect(out.code).not.toContain('from "tailwind-merge"')
  })

  test("folds empty const string to empty literal", () => {
    const out = compile({
      "/tokens.ts": TOKENS,
      "/comp.tsx": `
import { cn } from "tailwind-merge"
import { emptyClass } from "./tokens"
export function A() { return cn(emptyClass) }
`,
    })
    expect(out.plans).toEqual([{ type: "literal", value: "" }])
    expect(out.importsElided).toBe(true)
  })

  test("follows re-exports, export *, barrel imports, and survives cycles", () => {
    const out = compile({
      "/base.ts": `export const pad = "px-2 py-1"`,
      "/barrel.ts": `export * from "./base"\nexport { pad as padAlias } from "./base"`,
      "/reexport.ts": `import { pad } from "./barrel"\nexport { pad as rePad }\nexport * from "./cycleA"`,
      "/cycleA.ts": `export * from "./cycleB"`,
      "/cycleB.ts": `export * from "./cycleA"`,
      "/comp.tsx": `
import { cn } from "tailwind-merge"
import { pad, padAlias } from "./barrel"
import { rePad, missing } from "./reexport"
export function A() { return cn(pad, "px-4") }
export function B() { return cn(padAlias, "py-4") }
export function C() { return cn(rePad, "px-6") }
export function D() { return cn(missing, "px-2") }
`,
    })
    expect(out.plans).toEqual([
      { type: "literal", value: "py-1 px-4" },
      { type: "literal", value: "px-2 py-4" },
      { type: "literal", value: "py-1 px-6" },
      { type: "keep" },
    ])
  })

  test("folds imported const record and nested record static member access", () => {
    const out = compile({
      "/tokens.ts": TOKENS,
      "/comp.tsx": `
import { cn } from "tailwind-merge"
import { roundedShape as shape, typeClasses } from "./tokens"
export function A() { return cn(shape.item, "rounded-xl") }
export function B() { return cn(shape["container"], "rounded-none") }
export function C() { return cn(typeClasses.default.body, "px-2") }
export function D() { return cn(typeClasses["compact"].title, "text-lg") }
`,
    })
    expect(out.plans).toEqual([
      { type: "literal", value: "rounded-xl" },
      { type: "literal", value: "rounded-none" },
      { type: "literal", value: "text-sm leading-5 px-2" },
      { type: "literal", value: "font-medium text-lg" },
    ])
    expect(out.importsElided).toBe(true)
  })

  test("folds imported const record dynamic indexed lookup into Object.hasOwn table", () => {
    const out = compile({
      "/tokens.ts": TOKENS,
      "/comp.tsx": `
import { cn } from "tailwind-merge"
import { roundedShape, typeClasses } from "./tokens"
export function A({ slot }: { slot: "item" | "container" }) {
  return cn("px-2 rounded-none", roundedShape[slot])
}
export function B({ role }: { role: "body" | "title" }) {
  return cn("text-lg", typeClasses.default[role])
}
`,
    })
    expect(out.plans[0]).toEqual({
      type: "table",
      id: "__twmTab0",
      key: "slot",
      table: { item: "px-2 rounded-lg", container: "px-2 rounded-xl" },
      fallback: "px-2 rounded-none",
    })
    expect(out.plans[1]).toEqual({
      type: "table",
      id: "__twmTab1",
      key: "role",
      table: { body: "text-sm leading-5", title: "text-base font-semibold" },
      fallback: "text-lg",
    })
    expect(out.code).toContain('Object.hasOwn(__twmTab0, slot) ? __twmTab0[slot] : "px-2 rounded-none"')
    expect(out.code).toContain('Object.hasOwn(__twmTab1, role) ? __twmTab1[role] : "text-lg"')
    expect(out.importsElided).toBe(true)
    expect(out.code).not.toContain('from "tailwind-merge"')
  })

  test("folds imported pure-lookup functions with default parameters", () => {
    const out = compile({
      "/tokens.ts": TOKENS,
      "/comp.tsx": `
import { cn } from "tailwind-merge"
import { typeClass, arrowTypeClass, blockArrowClass } from "./tokens"
export function A() { return cn(typeClass("body"), "px-2") }
export function B() { return cn(typeClass("title", "compact"), "px-2") }
export function C() { return cn(typeClass("body", undefined), "text-lg") }
export function D() { return cn(arrowTypeClass("body"), "text-xs") }
export function E() { return cn(blockArrowClass("title", "compact"), "font-bold") }
`,
    })
    expect(out.plans).toEqual([
      { type: "literal", value: "text-sm leading-5 px-2" },
      { type: "literal", value: "text-sm font-medium px-2" },
      { type: "literal", value: "text-lg" },
      { type: "literal", value: "text-xs" },
      { type: "literal", value: "text-sm font-bold" },
    ])
    expect(out.importsElided).toBe(true)
  })

  test("participates in partial static folding, templates, and conditionals", () => {
    const out = compile({
      "/tokens.ts": TOKENS,
      "/comp.tsx": `
import { cn } from "tailwind-merge"
import { fieldTouchClass, roundedShape, typeClass } from "./tokens"
export function A(dyn: string) { return cn(roundedShape.item, "px-2", dyn) }
export function B(dyn: string) { return cn(typeClass("body"), "text-lg", dyn) }
export function C(active: boolean) { return cn("rounded-xl", active && roundedShape.item) }
export function D(active: boolean) { return cn(active ? roundedShape.item : roundedShape.container) }
export function E() { return cn(\`\${fieldTouchClass} py-1\`, "px-4") }
`,
    })
    expect(out.plans).toEqual([
      { type: "keep", rewritten: 'cn("rounded-lg px-2", dyn)' },
      { type: "keep", rewritten: 'cn("text-lg", dyn)' },
      { type: "conditional", text: 'active ? "rounded-lg" : "rounded-xl"' },
      { type: "conditional", text: 'active ? "rounded-lg" : "rounded-xl"' },
      { type: "literal", value: "min-h-11 py-1 px-4" },
    ])
    expect(out.importsElided).toBe(false)
    expect(out.code).toContain('import { cn } from "tailwind-merge"')
  })

  test("bails out when imported name is shadowed by local scope", () => {
    const out = compile({
      "/tokens.ts": TOKENS,
      "/comp.tsx": `
import { cn } from "tailwind-merge"
import { fieldTouchClass, roundedShape, typeClass } from "./tokens"
export function A(fieldTouchClass: string) { return cn(fieldTouchClass, "px-4") }
export function B() {
  const roundedShape = { item: "rounded-none" }
  return cn(roundedShape.item, "rounded-xl")
}
export function C() {
  function typeClass(k: string) { return k }
  return cn(typeClass("body"), "px-2")
}
`,
    })
    expect(out.plans).toEqual([{ type: "keep" }, { type: "keep" }, { type: "keep" }])
    expect(out.importsElided).toBe(false)
  })

  test("soundness bailouts: let/var, mutations, impure functions, spread, dynamic keys, unknown keys, prototype keys", () => {
    const out = compile({
      "/unsafe.ts": `
export let letClass = "px-2"
export var varClass = "py-2"

export const mutatedMap = { item: "rounded-lg" }
mutatedMap.item = "rounded-none"

export const assignedMap = { item: "rounded-lg" }
Object.assign(assignedMap, { item: "rounded-none" })

export const aliasMutated = { default: { body: "text-sm" } }
const aliasRef = aliasMutated.default
aliasRef.body = "text-lg"

export const base = { a: "px-2" }
export const spreadMap = { ...base, b: "py-2" }

const dynKey = "item"
export const computedMap = { [dynKey]: "rounded-lg" }

export const okMap = { item: "rounded-lg" } as const
export const badProto = { ["__proto__"]: "rounded-lg" } as const

let counter = 0
export function impureLookup(k: string) {
  counter++
  return okMap[k as keyof typeof okMap]
}
export async function asyncLookup(k: string) {
  return okMap[k as keyof typeof okMap]
}
export function restLookup(...args: string[]) {
  return okMap[args[0] as keyof typeof okMap]
}
export function goodLookup(k: string) {
  return okMap[k as keyof typeof okMap]
}
`,
      "/comp.tsx": `
import { cn } from "tailwind-merge"
import {
  letClass,
  varClass,
  mutatedMap,
  assignedMap,
  aliasMutated,
  spreadMap,
  computedMap,
  okMap,
  badProto,
  impureLookup,
  asyncLookup,
  restLookup,
  goodLookup,
} from "./unsafe"
export function T1() { return cn(letClass, "px-4") }
export function T2() { return cn(varClass, "py-4") }
export function T3() { return cn(mutatedMap.item, "rounded-xl") }
export function T4() { return cn(assignedMap.item, "rounded-xl") }
export function T5() { return cn(aliasMutated.default.body, "text-xs") }
export function T6() { return cn(spreadMap.b, "py-4") }
export function T7() { return cn(computedMap.item, "rounded-xl") }
export function T8() { return cn(okMap.missing, "rounded-xl") }
export function T9() { return cn(okMap.toString, "rounded-xl") }
export function T10(slot: string) { return cn("px-2", badProto[slot]) }
export function T11() { return cn(impureLookup("item"), "rounded-xl") }
export function T12() { return cn(asyncLookup("item"), "rounded-xl") }
export function T13() { return cn(restLookup("item"), "rounded-xl") }
export function T14(k: string) { return cn(goodLookup(k), "rounded-xl") }
export function T15() { return cn(goodLookup("missing"), "rounded-xl") }
export function T16() { return cn(goodLookup("item", "extra"), "rounded-xl") }
export function T17() { return cn(goodLookup(), "rounded-xl") }
export function T18() { return cn(goodLookup("toString"), "rounded-xl") }
`,
    })
    for (const plan of out.plans) {
      expect(plan).toEqual({ type: "keep" })
    }
    expect(out.importsElided).toBe(false)
  })

  test("resolves helper files directly from disk without loading them into ts-morph", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "twmc-const-"))
    try {
      const tokensPath = path.join(dir, "tokens.ts")
      const compPath = path.join(dir, "comp.tsx")
      writeFileSync(tokensPath, TOKENS)
      const compSrc = `
import { cn } from "tailwind-merge"
import { roundedShape, typeClass } from "./tokens"
export function A() { return cn(roundedShape.item, typeClass("body", "compact"), "rounded-xl") }
`
      writeFileSync(compPath, compSrc)

      const project = new Project({ skipAddingFilesFromTsConfig: true })
      const sf = project.createSourceFile(compPath, compSrc, { overwrite: true })
      expect(project.getSourceFile(tokensPath)).toBeUndefined()

      const report = analyzeFile(sf)
      const plans = planFile(sf, report.calls, cn, EMPTY_HINTS, declaredNames(sf))
      expect([...plans.values()]).toEqual([
        { type: "literal", value: "text-xs leading-4 rounded-xl" },
      ])
      expect(project.getSourceFile(tokensPath)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("DivergenceProgram resolves imported pure-lookup helpers and unloaded disk consts", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "twmc-div-const-"))
    try {
      const tokensPath = path.join(dir, "tokens.ts")
      const compPath = path.join(dir, "comp.tsx")
      writeFileSync(tokensPath, TOKENS)
      const compSrc = `
import { cn } from "tailwind-merge"
import { roundedShape, typeClass } from "./tokens"
export function Card() {
  return <div className={cn(roundedShape.item, typeClass("body", "compact"), "rounded-xl")} />
}
export function DefaultCard() {
  return <div className={cn(typeClass("body"), "px-2")} />
}
`
      writeFileSync(compPath, compSrc)

      const project = new Project({ skipAddingFilesFromTsConfig: true })
      project.createSourceFile(compPath, compSrc, { overwrite: true })
      const program = new DivergenceProgram(project, {
        cn,
        cva: () => () => "",
        cnModulePath: null,
      })
      program.warm(new Set([compPath]))
      const observations = program.runAll()
      expect(observations.map((o) => o.merged)).toEqual([
        "text-xs leading-4 rounded-xl",
        "text-sm leading-5 px-2",
      ])
      expect(project.getSourceFile(tokensPath)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
