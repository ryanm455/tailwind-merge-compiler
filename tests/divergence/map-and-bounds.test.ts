import { describe, expect, test } from "bun:test"
import { Project } from "ts-morph"
import { DivergenceProgram } from "../../src/divergence/analyze"
import { cn } from "../../playground/src/lib/utils"

const cvaStub = () => () => ""

function run(source: string, extra = "", maxContexts?: number) {
  const project = new Project({ useInMemoryFileSystem: true })
  project.createSourceFile(
    "/x.tsx",
    `import { cn } from "tailwind-merge";\n${extra}\n${source}`,
  )
  const program = new DivergenceProgram(project, {
    cn,
    cva: cvaStub,
    cnModulePath: null,
    maxContexts,
  })
  program.warm()
  return program.runAll()
}

describe("array .map() child threading", () => {
  test("descends into a map callback and folds static cn calls", () => {
    const calls = run(
      `export function List() {
        const items = [1, 2, 3]
        return <ul>{items.map(() => <li className={cn("px-4", "px-6")} />)}</ul>
      }`,
    )
    const folded = calls.filter((c) => c.merged)
    expect(folded.map((c) => c.merged)).toEqual(["px-6"])
  })

  test("a map item used in the class name stays dynamic", () => {
    const calls = run(
      `const Item = ({ label }) => <li className={cn("px-4", label)} />
       export function List() {
         const items = ["a", "b"]
         return <ul>{items.map((item) => <Item label={item} />)}</ul>
       }`,
    )
    expect(calls.filter((c) => c.merged)).toHaveLength(0)
  })
})

describe("context memo bounds", () => {
  const badges = Array.from({ length: 10 }, (_, i) => `<Badge color="c${i}" />`).join("\n      ")

  test("maxContexts caps how many distinct prop contexts are evaluated", () => {
    const source = `const Badge = ({ color }) => <span className={cn("base", color === "red" ? "bg-red" : "bg-blue")} />
       export function App() {
         return <>${badges}<Badge color="red" /></>
       }`
    // Every component is also evaluated once as a root with an empty context,
    // which occupies one slot of the per-component cap. maxContexts=5 therefore
    // allows the root plus four call-site contexts (c0..c3).
    const bounded = run(source, "", 5)
    const unbounded = run(source)
    expect(bounded.length).toBe(4)
    expect(unbounded.length).toBe(11)
    expect(unbounded.filter((c) => c.merged).map((c) => c.merged).sort()).toEqual(
      Array.from({ length: 10 }, () => "base bg-blue").concat("base bg-red").sort(),
    )
  })
})
