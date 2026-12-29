import { describe, expect, test } from "bun:test"
import { Project } from "ts-morph"
import { DivergenceProgram } from "../../src/divergence/analyze"
import { buildUseSiteIndex } from "../../src/divergence/useSites"
import { computeKeptSplit } from "../../src/divergence"
import { analyzeProject } from "../../src/analyzer/analyze"
import { buildFoldHints } from "../../src/transform/plan"
import { twMerge } from "tailwind-merge"

function setupProject(files: Record<string, string>) {
  const project = new Project({ useInMemoryFileSystem: true })
  for (const [path, content] of Object.entries(files)) {
    project.createSourceFile(path, content, { overwrite: true })
  }
  const cn = (...args: unknown[]) => twMerge(...(args as string[]))
  const program = new DivergenceProgram(project, {
    cn,
    cva: () => () => "",
    cnModulePath: null,
  })
  program.warm()
  const allObservations = program.runAll()
  const foldHints = buildFoldHints(
    allObservations,
    program.dynamicByCall,
    program.dynamicFromCall,
    cn,
  )
  const useSites = buildUseSiteIndex(program, project, null)
  const reports = analyzeProject(project)
  return { project, program, cn, foldHints, useSites, reports }
}

describe("kept sites residual split", () => {
  test("file exporting two components where only one is rendered splits kept calls between shipping and tree-shaken", () => {
    const { project, program, cn, foldHints, useSites, reports } = setupProject({
      "/components.tsx": `
        import { cn } from "tailwind-merge";

        export function RenderedComponent({ className }: { className?: string }) {
          return <div className={cn("p-4 font-bold", className)} />;
        }

        export function UnrenderedComponent({ className }: { className?: string }) {
          return <div className={cn("m-4 text-red-500", className)} />;
        }
      `,
      "/App.tsx": `
        import { RenderedComponent } from "./components";

        export function App({ dynamicClass }: { dynamicClass: string }) {
          return <RenderedComponent className={dynamicClass} />;
        }
      `,
    })

    const { kept } = computeKeptSplit(
      project,
      reports,
      cn,
      foldHints,
      useSites,
      program,
    )

    // RenderedComponent has a kept call site (dynamic className from App)
    // UnrenderedComponent has a kept call site (dynamic className, no use sites)
    expect(kept.total).toBe(2)
    expect(kept.rendered).toBe(1)
    expect(kept.unused).toBe(1)
    expect(kept.unattributed).toBe(0)
  })

  test("unattributed call outside of components is counted in unattributed", () => {
    const { project, program, cn, foldHints, useSites, reports } = setupProject({
      "/constants.ts": `
        import { cn } from "tailwind-merge";

        declare const someDynamicValue: string;
        export const DEFAULT_CLASSES = cn("base-style", someDynamicValue);
      `,
    })

    const { kept } = computeKeptSplit(
      project,
      reports,
      cn,
      foldHints,
      useSites,
      program,
    )

    expect(kept.total).toBe(1)
    expect(kept.rendered).toBe(0)
    expect(kept.unused).toBe(0)
    expect(kept.unattributed).toBe(1)
  })
})
