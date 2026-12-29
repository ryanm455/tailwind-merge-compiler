import { describe, expect, test } from "bun:test"
import { Project } from "ts-morph"
import { DivergenceProgram } from "../../src/divergence/analyze"

describe("import resolution in divergence analysis", () => {
  test("follows a locally aliased named component import", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/card.tsx",
      `import { cn } from "tailwind-merge"
       export const Card = ({ tone }: { tone: string }) => <div className={cn("rounded", tone)} />`,
    )
    project.createSourceFile(
      "/page.tsx",
      `import { Card as PrimaryCard } from "./card"
       export const Page = () => <PrimaryCard tone="shadow-sm" />`,
    )

    const program = new DivergenceProgram(project, {
      cn: (...args: unknown[]) => args.filter((arg): arg is string => typeof arg === "string").join(" "),
      cva: () => () => "",
      cnModulePath: null,
    })
    program.warm()

    expect(program.runAll().map((call) => call.merged)).toEqual(["rounded shadow-sm"])
  })

  test("resolves components and constants re-exported via barrel export *", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/ui/button.tsx",
      `import { cn } from "tailwind-merge"
       export const BUTTON_BASE = "inline-flex items-center"
       export const Button = ({ tone }: { tone: string }) => <button className={cn(BUTTON_BASE, tone)} />`,
    )
    project.createSourceFile("/ui/index.ts", `export * from "./button"`)
    project.createSourceFile("/components/index.ts", `export * from "../ui"`)
    project.createSourceFile(
      "/page.tsx",
      `import { Button, BUTTON_BASE } from "./components"
       import * as UI from "./components"
       export const Page = () => (
         <div>
           <Button tone={BUTTON_BASE} />
           <UI.Button tone="font-medium" />
         </div>
       )`,
    )

    const program = new DivergenceProgram(project, {
      cn: (...args: unknown[]) => args.filter((arg): arg is string => typeof arg === "string").join(" "),
      cva: () => () => "",
      cnModulePath: null,
    })
    program.warm()

    expect(program.resolveExport("/components/index.ts", "Button").kind).toBe("component")
    expect(program.resolveExport("/components/index.ts", "BUTTON_BASE")).toEqual({
      kind: "value",
      value: { kind: "string", value: "inline-flex items-center" },
    })
    expect(program.resolveExport("/components/index.ts", "default").kind).toBe("unknown")

    const merged = program
      .runAll()
      .filter((call) => call.at === "Button")
      .map((call) => call.merged)
    expect(merged).toContain("inline-flex items-center font-medium")
    expect(merged).toContain("inline-flex items-center inline-flex items-center")
  })

  test("guards against cyclic export * barrel re-exports", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/badge.tsx",
      `import { cn } from "tailwind-merge"
       export const Badge = ({ tone }: { tone: string }) => <span className={cn("px-2", tone)} />`,
    )
    project.createSourceFile("/a.ts", `export * from "./b"`)
    project.createSourceFile(
      "/b.ts",
      `export * from "./a"
       export * from "./badge"`,
    )
    project.createSourceFile(
      "/page.tsx",
      `import { Badge, Missing } from "./a"
       export const Page = () => <Badge tone="py-1" />
       export const Ref = Missing`,
    )

    const program = new DivergenceProgram(project, {
      cn: (...args: unknown[]) => args.filter((arg): arg is string => typeof arg === "string").join(" "),
      cva: () => () => "",
      cnModulePath: null,
    })
    program.warm()

    expect(program.resolveExport("/a.ts", "Badge").kind).toBe("component")
    expect(program.resolveExport("/a.ts", "Missing").kind).toBe("unknown")
    expect(program.runAll().map((call) => call.merged)).toEqual(["px-2 py-1"])
  })
})
