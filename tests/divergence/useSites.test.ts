import { describe, expect, test } from "bun:test"
import { Project } from "ts-morph"
import { DivergenceProgram } from "../../src/divergence/analyze"
import { buildUseSiteIndex } from "../../src/divergence/useSites"

function setupProgram(files: Record<string, string>) {
  const project = new Project({ useInMemoryFileSystem: true })
  for (const [path, content] of Object.entries(files)) {
    project.createSourceFile(path, content, { overwrite: true })
  }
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
  return { project, program }
}

describe("use-site index and classification", () => {
  test("two-level forward chain resolves transitively", () => {
    const { project, program } = setupProgram({
      "/Inner.tsx": `
        import { cn } from "tailwind-merge";
        export function Inner({ className }: { className?: string }) {
          return <div className={cn("p-2", className)} />;
        }
      `,
      "/Middle.tsx": `
        import { cn } from "tailwind-merge";
        import { Inner } from "./Inner";
        export function Middle({ className }: { className?: string }) {
          return <Inner className={cn("m-2", className)} />;
        }
      `,
      "/App.tsx": `
        import { Middle } from "./Middle";
        export function App() {
          return <Middle className="text-red-500" />;
        }
      `,
    })

    const index = buildUseSiteIndex(program, project, null)

    const inner = index.components.get("/Inner.tsx#Inner")
    const middle = index.components.get("/Middle.tsx#Middle")
    const app = index.components.get("/App.tsx#App")

    expect(middle?.status).toEqual({ type: "resolvable" })
    expect(inner?.status).toEqual({ type: "resolvable" })
    // App is a root page with no use sites
    expect(app?.status).toEqual({ type: "poisoned", reason: "no-use-sites" })
    expect(index.report.fullyResolvableCount).toBe(2)
  })

  test("three-level forward chain resolves transitively", () => {
    const { project, program } = setupProgram({
      "/Level1.tsx": `
        import { cn } from "tailwind-merge";
        export function Level1({ className }: { className?: string }) {
          return <div className={cn("p-1", className)} />;
        }
      `,
      "/Level2.tsx": `
        import { cn } from "tailwind-merge";
        import { Level1 } from "./Level1";
        export function Level2({ className }: { className?: string }) {
          return <Level1 className={cn("p-2", className)} />;
        }
      `,
      "/Level3.tsx": `
        import { cn } from "tailwind-merge";
        import { Level2 } from "./Level2";
        export function Level3({ className }: { className?: string }) {
          return <Level2 className={cn("p-3", className)} />;
        }
      `,
      "/Page.tsx": `
        import { Level3 } from "./Level3";
        export function Page() {
          return <Level3 className="font-bold" />;
        }
      `,
    })

    const index = buildUseSiteIndex(program, project, null)

    const l1 = index.components.get("/Level1.tsx#Level1")
    const l2 = index.components.get("/Level2.tsx#Level2")
    const l3 = index.components.get("/Level3.tsx#Level3")

    expect(l3?.status).toEqual({ type: "resolvable" })
    expect(l2?.status).toEqual({ type: "resolvable" })
    expect(l1?.status).toEqual({ type: "resolvable" })
    expect(index.report.fullyResolvableCount).toBe(3)
  })

  test("cycle in component forwarding remains poisoned at fixpoint", () => {
    const { project, program } = setupProgram({
      "/A.tsx": `
        import { cn } from "tailwind-merge";
        import { CompB } from "./B";
        export function CompA({ className }: { className?: string }) {
          return <CompB className={cn("from-a", className)} />;
        }
      `,
      "/B.tsx": `
        import { cn } from "tailwind-merge";
        import { CompA } from "./A";
        export function CompB({ className }: { className?: string }) {
          return <CompA className={cn("from-b", className)} />;
        }
      `,
    })

    const index = buildUseSiteIndex(program, project, null)

    const compA = index.components.get("/A.tsx#CompA")
    const compB = index.components.get("/B.tsx#CompB")

    expect(compA?.status).toEqual({ type: "poisoned", reason: "forwarded-prop" })
    expect(compB?.status).toEqual({ type: "poisoned", reason: "forwarded-prop" })
    expect(index.report.fullyResolvableCount).toBe(0)
  })

  test("component with one bad use site among many poisons the whole component", () => {
    const { project, program } = setupProgram({
      "/Target.tsx": `
        import { cn } from "tailwind-merge";
        export function Target({ className }: { className?: string }) {
          return <div className={cn("base", className)} />;
        }
      `,
      "/Good1.tsx": `
        import { Target } from "./Target";
        export function Good1() {
          return <Target className="p-1" />;
        }
      `,
      "/Good2.tsx": `
        import { Target } from "./Target";
        export function Good2() {
          return <Target className="p-2" />;
        }
      `,
      "/Bad.tsx": `
        import { Target } from "./Target";
        export function Bad({ dynamic }: { dynamic: string }) {
          return <Target className={\`p-\${dynamic}\`} />;
        }
      `,
    })

    const index = buildUseSiteIndex(program, project, null)
    const target = index.components.get("/Target.tsx#Target")

    expect(target?.useSites).toHaveLength(3)
    expect(target?.status).toEqual({ type: "poisoned", reason: "template-interpolation" })
    expect(index.report.fullyResolvableCount).toBe(0)
  })

  test("same-named component in two files does not merge", () => {
    const { project, program } = setupProgram({
      "/ui/Button.tsx": `
        import { cn } from "tailwind-merge";
        export function Button({ className }: { className?: string }) {
          return <button className={cn("ui-btn", className)} />;
        }
      `,
      "/custom/Button.tsx": `
        import { cn } from "tailwind-merge";
        export function Button({ className }: { className?: string }) {
          return <button className={cn("custom-btn", className)} />;
        }
      `,
      "/Page1.tsx": `
        import { Button } from "./ui/Button";
        export function Page1() {
          return <Button className="text-white" />;
        }
      `,
      "/Page2.tsx": `
        import { Button } from "./custom/Button";
        declare function getDynamic(): string;
        export function Page2() {
          return <Button className={getDynamic()} />;
        }
      `,
    })

    const index = buildUseSiteIndex(program, project, null)

    const uiButton = index.components.get("/ui/Button.tsx#Button")
    const customButton = index.components.get("/custom/Button.tsx#Button")

    expect(uiButton?.status).toEqual({ type: "resolvable" })
    expect(customButton?.status).toEqual({ type: "poisoned", reason: "opaque-call" })
    expect(index.report.fullyResolvableCount).toBe(1)
  })
})
