import { describe, expect, test } from "bun:test"
import { Project } from "ts-morph"
import { cva } from "class-variance-authority"
import { DivergenceProgram } from "../../src/divergence/analyze"
import { cn } from "../../playground/src/lib/utils"

function run(source: string, extra = "") {
  const project = new Project({ useInMemoryFileSystem: true })
  project.createSourceFile(
    "/x.tsx",
    `import { cn } from "tailwind-merge";\nimport { cva } from "class-variance-authority";\n${extra}\n${source}`,
  )
  const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
  program.warm()
  return program.runAll()
}

const FACTORY = `const badgeVariants = cva("base", {
  variants: {
    color: { red: "bg-red-500", blue: "bg-blue-500" },
    size: { sm: "text-sm", lg: "text-lg" },
  },
  defaultVariants: { color: "red", size: "sm" },
})`

describe("cva in divergence analysis", () => {
  test("module-level factory invocation applies variants at the call site", () => {
    const calls = run(
      FACTORY,
      `const Badge = ({ color }) => <span className={cn(badgeVariants({ color }))} />\nexport function App() { return <Badge color="blue" /> }`,
    )
    // The real cva also applies the default size ("sm"), so both call-site and
    // root evaluations fold to the same fully-resolved string.
    const folded = calls.filter((c) => c.merged).map((c) => c.merged)
    expect(folded).toEqual(["base bg-blue-500 text-sm"])
  })

  test("defaultVariants apply when the variant is not passed", () => {
    const calls = run(
      FACTORY,
      `const Badge = ({ size }) => <span className={cn(badgeVariants({ size }))} />\nexport function App() { return <Badge size="lg" /> }`,
    )
    const folded = calls.filter((c) => c.merged).map((c) => c.merged)
    expect(folded).toEqual(["base bg-red-500 text-lg"])
  })

  test("a prop omitted entirely falls back to all defaultVariants", () => {
    const calls = run(
      FACTORY,
      `const Badge = ({ color, size }) => <span className={cn(badgeVariants({ color, size }))} />\nexport function App() { return <Badge /> }`,
    )
    const folded = calls.filter((c) => c.merged).map((c) => c.merged)
    expect(folded).toEqual(["base bg-red-500 text-sm"])
  })

  test("a factory stored in a component-local variable is invocable", () => {
    const calls = run(
      `const Button = () => {
        const styles = cva("btn", { variants: { kind: { primary: "bg-primary" } } })
        return <button className={cn(styles({ kind: "primary" }))} />
      }`,
    )
    const folded = calls.filter((c) => c.merged).map((c) => c.merged)
    expect(folded).toContain("btn bg-primary")
  })

  test("an unknown variant option makes the call dynamic (no fold)", () => {
    const calls = run(
      FACTORY,
      `const Badge = ({ color }) => <span className={cn(badgeVariants({ color }))} />`,
    )
    // Badge evaluated as a root: `color` is dynamic, so nothing folds.
    expect(calls.filter((c) => c.merged)).toHaveLength(0)
  })

  test("quoted variant keys (e.g. inline-end) resolve without retaining quotes", () => {
    const calls = run(
      `const addonVariants = cva("base", {
        variants: {
          align: {
            "inline-start": "order-first pl-3",
            "inline-end": "order-last pr-3",
          },
        },
        defaultVariants: { align: "inline-start" },
      })`,
      `const Addon = ({ align = "inline-start" }) => <div className={cn(addonVariants({ align }))} />\nexport function App() { return <><Addon align="inline-end" /><Addon /></> }`,
    )
    const folded = calls.map((c) => c.merged)
    expect(folded).toContain("base order-last pr-3")
    expect(folded).toContain("base order-first pl-3")
  })

  test("missing cva runtime marks cva calls dynamic instead of fabricating base-only strings", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/x.tsx",
      `import { cn } from "tailwind-merge";\nimport { cva } from "class-variance-authority";\n${FACTORY}\nconst Badge = ({ color }) => <span className={cn(badgeVariants({ color }))} />\nexport function App() { return <Badge color="blue" /> }`,
    )
    const program = new DivergenceProgram(project, { cn, cva: null, cnModulePath: null })
    program.warm()
    const calls = program.runAll()
    expect(calls).toHaveLength(0)
    expect(program.dynamicByCall.size).toBeGreaterThan(0)
  })
})
