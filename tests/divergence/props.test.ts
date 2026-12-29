import { describe, expect, test } from "bun:test"
import { Project } from "ts-morph"
import { DivergenceProgram } from "../../src/divergence/analyze"

function run(source: string, extra = "") {
  const project = new Project({ useInMemoryFileSystem: true })
  project.createSourceFile(
    "/x.tsx",
    `import { cn } from "tailwind-merge";\n${extra}\n${source}`,
  )
  const cn = (...args: unknown[]) =>
    args
      .flat(Infinity)
      .filter((x): x is string => typeof x === "string" && x.length > 0)
      .join(" ")
  const program = new DivergenceProgram(project, {
    cn,
    cva: () => () => "",
    cnModulePath: null,
  })
  program.warm()
  return program.runAll()
}

describe("prop semantics in divergence analysis", () => {
  test("single-props component at root: props.className is dynamic (no fold)", () => {
    const calls = run(`const Card = (props) => <div className={cn("rounded-xl", props.className)} />`)
    expect(calls).toHaveLength(0)
  })

  test("destructured component at root: unbound className is dynamic (no fold)", () => {
    const calls = run(`const Card = ({ className }) => <div className={cn("rounded-xl", className)} />`)
    expect(calls).toHaveLength(0)
  })

  test("destructured component with missing prop folds to static", () => {
    const calls = run(
      `const Card = ({ className }) => <div className={cn("rounded-xl", className)} />`,
      `export function Page() { return <Card title="Hi" /> }`,
    )
    const folded = calls.filter((c) => c.merged)
    expect(folded).toHaveLength(1)
    expect(folded[0].merged).toBe("rounded-xl")
  })

  test("single-props component with known call-site prop folds", () => {
    const calls = run(
      `const Card = (props) => <div className={cn("rounded-xl", props.className)} />`,
      `export function Page() { return <Card className="shadow-sm" /> }`,
    )
    const folded = calls.filter((c) => c.merged)
    expect(folded).toHaveLength(1)
    expect(folded[0].merged).toBe("rounded-xl shadow-sm")
  })

  test("default value applies when prop is omitted at the call site", () => {
    const calls = run(
      `const Card = ({ tone = "neutral" }) => <div className={cn("rounded-xl", tone)} />`,
      `export function Page() { return <Card title="Hi" /> }`,
    )
    const folded = calls.filter((c) => c.merged)
    expect(folded.length).toBeGreaterThan(0)
    for (const call of folded) expect(call.merged).toBe("rounded-xl neutral")
  })
})
