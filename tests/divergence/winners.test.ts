import { describe, expect, test } from "bun:test"
import { Project } from "ts-morph"
import { cva } from "class-variance-authority"
import { DivergenceProgram } from "../../src/divergence/analyze"
import { cn } from "../../playground/src/lib/utils"

function run(source: string, extra = "") {
  const project = new Project({ useInMemoryFileSystem: true })
  project.createSourceFile(
    "/x.tsx",
    `import { cn } from "tailwind-merge";\n${extra}\n${source}`,
  )
  const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
  program.warm()
  return program.runAll()
}

function observation(calls: ReturnType<typeof run>, index = 0) {
  return calls.filter((c) => c.dropped.length > 0)[index]
}

describe("real cn produces real winners", () => {
  test("Badge's base-vs-caller padding collision names its winner", () => {
    const calls = run(
      `const Badge = ({ className }) => <span className={cn("p-4 rounded-md", className)} />`,
      `export function Page() { return <Badge className="p-8" /> }`,
    )
    const divergent = observation(calls)
    expect(divergent?.dropped).toEqual(["p-4"])
    expect(divergent?.winners).toEqual(["p-8"])
  })

  test("two independent collisions in one call produce two winners", () => {
    const calls = run(
      `const Badge = ({ className }) => <span className={cn("p-4 rounded-md", className)} />`,
      `export function Page() { return <Badge className="p-8 rounded-lg" /> }`,
    )
    const divergent = observation(calls)
    expect(divergent?.dropped).toEqual(["p-4", "rounded-md"])
    expect(divergent?.winners).toEqual(["p-8", "rounded-lg"])
  })

  test("cards keep their own winner when the caller only overrides one side", () => {
    const calls = run(
      `const Card = ({ className }) => <div className={cn("rounded-xl", className)} />`,
      `export function Page() { return <Card className="rounded-lg" /> }`,
    )
    const divergent = observation(calls)
    expect(divergent?.dropped).toEqual(["rounded-xl"])
    expect(divergent?.winners).toEqual(["rounded-lg"])
  })

  test("winners are per dropped class, not per call", () => {
    const calls = run(
      `const Badge = ({ className }) => <span className={cn("p-4 rounded-md", className)} />`,
      `export function Page() {
        return (
          <>
            <Badge className="p-8" />
            <Badge className="rounded-lg" />
          </>
        )
      }`,
    )
    const all = calls.filter((c) => c.dropped.length > 0)
    const byMerged = new Map(all.map((c) => [c.merged, c]))
    expect(byMerged.get("rounded-md p-8"))?.toEqual({
      ...byMerged.get("rounded-md p-8"),
      dropped: ["p-4"],
      winners: ["p-8"],
    })
    expect(byMerged.get("p-4 rounded-lg"))?.toEqual({
      ...byMerged.get("p-4 rounded-lg"),
      dropped: ["rounded-md"],
      winners: ["rounded-lg"],
    })
  })

  test("parenthesised JSX inside an attribute value (action props) is walked", () => {
    // Next-page pattern: `action={flag ? (<Link className={cn(...)} />) : null}`
    const calls = run(
      `const Link = ({ children }) => <a>{children}</a>`,
      `export function Page() {
        return <div action={flag ? (<Link className={cn("p-4 rounded-md")} />) : null} />
      }`,
    )
    const folded = calls.filter((c) => c.merged).map((c) => c.raw)
    expect(folded).toContain("p-4 rounded-md")
  })

  test("unparenthesised ternary JSX in an attribute value already folds", () => {
    const calls = run(
      `const Link = ({ children }) => <a>{children}</a>`,
      `export function Page() {
        return <div action={flag ? <Link className={cn("p-4 rounded-md")} /> : null} />
      }`,
    )
    const folded = calls.filter((c) => c.merged).map((c) => c.raw)
    expect(folded).toContain("p-4 rounded-md")
  })
})