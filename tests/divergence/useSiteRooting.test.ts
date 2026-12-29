import { describe, expect, test } from "bun:test"
import { Project, SyntaxKind } from "ts-morph"
import { cva } from "class-variance-authority"
import clsx from "clsx"
import { DivergenceProgram } from "../../src/divergence/analyze"
import { buildUseSiteIndex } from "../../src/divergence/useSites"
import { buildFoldHints, planFile, declaredNames } from "../../src/transform/plan"
import { analyzeProject } from "../../src/analyzer/analyze"
import { cn } from "../../playground/src/lib/utils"

describe("Stage 2: Rooting the walk at collected use sites", () => {
  test("evaluates fully resolvable components in dependency order with forwarded props", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/components.tsx",
      `import { cn } from "tailwind-merge"

export const Inner = ({ className }: { className?: string }) => (
  <div className={cn("p-2 font-medium", className)} />
)

export const Middle = ({ className }: { className?: string }) => (
  <Inner className={cn("m-4 text-sm", className)} />
)

export const Outer = ({ className }: { className?: string }) => (
  <Middle className={cn("rounded-lg border", className)} />
)

export function Page() {
  return (
    <>
      <Outer className="bg-red-500" />
      <Outer className="bg-blue-500" />
    </>
  )
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)

    // Outer, Middle, Inner must all be resolvable in dependency order
    expect(useSites.fullyResolvable.map((c) => c.name)).toEqual(["Outer", "Middle", "Inner"])

    // Evaluate use sites
    const useSiteObs = program.runUseSites(useSites)
    expect(useSiteObs.length).toBeGreaterThan(0)

    // Synthetic roots pass
    const syntheticObs = program.runAll()
    const allObs = [...useSiteObs, ...syntheticObs]

    const hints = buildFoldHints(allObs, program.dynamicByCall, program.dynamicFromCall, cn)

    // Inner, Middle, and Outer should all have neverDroppedTokens
    expect(hints.neverDroppedTokens.size).toBe(3)

    const sf = project.getSourceFileOrThrow("/components.tsx")
    const rep = analyzeProject(project)
    const plans = planFile(sf, rep[0].calls, cn, hints, declaredNames(sf))

    for (const [, plan] of plans) {
      expect(plan.type).not.toBe("keep")
    }
  })

  test("NEVER roots a poisoned component or one with no use sites at its use sites", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/poisoned.tsx",
      `import { cn } from "tailwind-merge"

// Poisoned by unknown spread
export const PoisonedComp = ({ className, ...rest }: { className?: string; [key: string]: any }) => (
  <div className={cn("p-4 text-xs", className)} {...rest} />
)

// No use sites
export const UnusedComp = ({ className }: { className?: string }) => (
  <div className={cn("p-6 text-lg", className)} />
)

// Resolvable component
export const GoodComp = ({ className }: { className?: string }) => (
  <div className={cn("p-8 font-bold", className)} />
)

export function Page(props: any) {
  return (
    <>
      <PoisonedComp {...props.unknownSpread} />
      <GoodComp className="text-green-500" />
    </>
  )
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)

    const goodSummary = useSites.components.get("/poisoned.tsx#GoodComp")
    const poisonedSummary = useSites.components.get("/poisoned.tsx#PoisonedComp")
    const unusedSummary = useSites.components.get("/poisoned.tsx#UnusedComp")

    expect(goodSummary?.status.type).toBe("resolvable")
    expect(poisonedSummary?.status.type).toBe("poisoned")
    expect(unusedSummary?.status.type).toBe("poisoned")
    expect(unusedSummary?.status.reason).toBe("no-use-sites")

    // runUseSites must only evaluate GoodComp
    const useSiteObs = program.runUseSites(useSites)
    const evaluatedFilesAndLines = useSiteObs.map((o) => `${o.file}#${o.line}`)

    // GoodComp's cn() is at line 15
    expect(evaluatedFilesAndLines.some((k) => k.includes("/poisoned.tsx#15"))).toBe(true)

    // PoisonedComp (line 5) and UnusedComp (line 10) must NOT be evaluated by runUseSites
    expect(evaluatedFilesAndLines.some((k) => k.includes("/poisoned.tsx#5"))).toBe(false)
    expect(evaluatedFilesAndLines.some((k) => k.includes("/poisoned.tsx#10"))).toBe(false)
  })

  test("respects maxContexts and poisons components exceeding threshold", () => {
    const project = new Project({ useInMemoryFileSystem: true })

    // Generate 25 distinct use sites
    const useSitesJsx = Array.from({ length: 25 }, (_, i) => `<TargetComp className="class-${i}" />`).join("\n")

    project.createSourceFile(
      "/overflow.tsx",
      `import { cn } from "tailwind-merge"

export const TargetComp = ({ className }: { className?: string }) => (
  <div className={cn("p-4", className)} />
)

export function Page() {
  return (
    <div>
      ${useSitesJsx}
    </div>
  )
}
`,
    )

    // Program with maxContexts: 10
    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null, maxContexts: 10 })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)
    expect(useSites.fullyResolvable.length).toBe(1)

    // runUseSites should detect that TargetComp has 25 contexts > maxContexts (10) and mark it poisoned
    const useSiteObs = program.runUseSites(useSites)
    expect(useSiteObs.length).toBe(0)

    const targetSummary = useSites.components.get("/overflow.tsx#TargetComp")
    expect(targetSummary?.status.type).toBe("poisoned")
  })

  test("differential soundness gate across newly compiled use-site rooted components", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/soundness.tsx",
      `import { cn } from "tailwind-merge"

export const Card = ({ className }: { className?: string }) => (
  <div className={cn("p-4 rounded-md border", className)} />
)

export const Badge = ({ className }: { className?: string }) => (
  <span className={cn("inline-flex items-center px-2 py-0.5 text-xs font-semibold rounded-full", className)} />
)

export const Alert = ({ className }: { className?: string }) => (
  <div className={cn("relative w-full rounded-lg border p-4", className)} />
)

export function Page() {
  return (
    <>
      <Card className="bg-card text-card-foreground shadow-sm" />
      <Card className="text-destructive border-red-500" />
      <Badge className="bg-primary text-primary-foreground" />
      <Badge className="bg-secondary text-secondary-foreground" />
      <Alert className="border-destructive/50 text-destructive" />
      <Alert className="border-border text-foreground" />
    </>
  )
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)
    const useSiteObs = program.runUseSites(useSites)
    const syntheticObs = program.runAll()
    const allObs = [...useSiteObs, ...syntheticObs]

    const hints = buildFoldHints(allObs, program.dynamicByCall, program.dynamicFromCall, cn)
    const sf = project.getSourceFileOrThrow("/soundness.tsx")
    const rep = analyzeProject(project)
    const plans = planFile(sf, rep[0].calls, cn, hints, declaredNames(sf))

    const byStart = new Map<number, any>()
    for (const c of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) byStart.set(c.getStart(), c)

    let checkedPairs = 0
    for (const [start, plan] of plans) {
      if (plan.type === "keep") continue
      const callNode = byStart.get(start)
      if (!callNode) continue

      const siteKey = `${sf.getFilePath()}\0${callNode.getStartLineNumber()}`
      const siteObs = allObs.filter((o) => o.file === sf.getFilePath() && o.line === callNode.getStartLineNumber())

      for (const obs of siteObs) {
        if (!obs.argValues || obs.argValues.length <= 1) continue
        const kArgs = obs.argValues.slice(1)
        const k = clsx(...kArgs)

        let emitted = ""
        if (plan.type === "literal") {
          emitted = plan.value
        } else if (plan.type === "passthrough") {
          emitted = k
        } else if (plan.type === "join") {
          const invariant = hints.neverDroppedTokens?.get(siteKey) ?? []
          emitted = clsx(invariant.join(" "), k)
        }

        const realCn = obs.merged
        expect(cn(emitted)).toBe(realCn)
        checkedPairs++
      }
    }

    expect(checkedPairs).toBeGreaterThan(0)
  })

  test("regression: component with prop lookup across multiple use sites is NOT folded to a literal", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/dashboard-panel.tsx",
      `import { cn } from "tailwind-merge"

type Tone = "neutral" | "brand" | "destructive"

const dividerTone: Record<Tone, string> = {
  neutral: "border-border",
  brand: "border-primary",
  destructive: "border-destructive",
}

export const DashboardPanel = ({ tone = "neutral" }: { tone?: Tone }) => (
  <div className={cn("border-b px-5 py-4", dividerTone[tone])} />
)

export function Page() {
  return (
    <>
      <DashboardPanel tone="brand" />
      <DashboardPanel tone="destructive" />
    </>
  )
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)
    const useSiteObs = program.runUseSites(useSites)
    const syntheticObs = program.runAll()
    const allObs = [...useSiteObs, ...syntheticObs]

    const resolvableComponents = new Set(useSites.fullyResolvable.map((c) => c.key))
    const hints = buildFoldHints(
      allObs,
      program.dynamicByCall,
      program.dynamicFromCall,
      cn,
      resolvableComponents,
    )

    const sf = project.getSourceFileOrThrow("/dashboard-panel.tsx")
    const rep = analyzeProject(project)
    const plans = planFile(sf, rep[0].calls, cn, hints, declaredNames(sf))

    for (const [, plan] of plans) {
      expect(plan.type).not.toBe("literal")
    }
  })

  test("regression: unrendered or poisoned component with default prop is never folded to a literal", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/unrendered-panel.tsx",
      `import { cn } from "tailwind-merge"

type Tone = "neutral" | "brand" | "destructive"
const dividerTone: Record<Tone, string> = {
  neutral: "border-border",
  brand: "border-primary",
  destructive: "border-destructive",
}

export const UnrenderedPanel = ({ tone = "neutral" }: { tone?: Tone }) => (
  <div className={cn("border-b px-5 py-4", dividerTone[tone])} />
)
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)
    const useSiteObs = program.runUseSites(useSites)
    const syntheticObs = program.runAll()
    const allObs = [...useSiteObs, ...syntheticObs]

    const resolvableComponents = new Set(useSites.fullyResolvable.map((c) => c.key))
    const hints = buildFoldHints(
      allObs,
      program.dynamicByCall,
      program.dynamicFromCall,
      cn,
      resolvableComponents,
    )

    // UnrenderedPanel has 0 use sites -> noUseSites (not resolvable).
    // It must NOT receive a singleMerged entry.
    const panelKey = `/unrendered-panel.tsx\u000010`
    expect(hints.singleMerged.has(panelKey)).toBe(false)

    const sf = project.getSourceFileOrThrow("/unrendered-panel.tsx")
    const rep = analyzeProject(project)
    const plans = planFile(sf, rep[0].calls, cn, hints, declaredNames(sf))

    for (const [, plan] of plans) {
      expect(plan.type).not.toBe("literal")
    }
  })

  test("regression: poisoned component with overridden base token is NOT emitted as join and stays kept", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/poisoned-join.tsx",
      `import { cn } from "tailwind-merge"

export const PoisonedBadge = ({ className, ...rest }: { className?: string; [key: string]: any }) => (
  <span className={cn("inline-flex px-2 py-0.5 text-xs bg-red-500", className)} {...rest} />
)

export function Page(props: any) {
  return (
    <div>
      <PoisonedBadge className="bg-blue-500" {...props.unknown} />
    </div>
  )
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)
    expect(useSites.components.get("/poisoned-join.tsx#PoisonedBadge")?.status.type).toBe("poisoned")

    const useSiteObs = program.runUseSites(useSites)
    const syntheticObs = program.runAll()
    const allObs = [...useSiteObs, ...syntheticObs]

    const resolvableComponents = new Set(useSites.fullyResolvable.map((c) => c.key))
    const hints = buildFoldHints(
      allObs,
      program.dynamicByCall,
      program.dynamicFromCall,
      cn,
      resolvableComponents,
    )

    const badgeSiteKey = `/poisoned-join.tsx\u00004`
    // Assert neverDroppedTokens is NOT populated for the poisoned component
    expect(hints.neverDroppedTokens.has(badgeSiteKey)).toBe(false)

    const sf = project.getSourceFileOrThrow("/poisoned-join.tsx")
    const rep = analyzeProject(project)
    const plans = planFile(sf, rep[0].calls, cn, hints, declaredNames(sf))

    // Assert the site is NOT emitted as join and instead stays kept
    const badgePlan = [...plans.values()][0]
    expect(badgePlan).toEqual({ type: "keep" })
  })

  test("regression: cva conditional plan fires in a POISONED component — source-based plans need no evidence", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/poisoned-cva.tsx",
      `import { cva } from "class-variance-authority"
import { cn } from "tailwind-merge"

const statusVariants = cva("rounded-full font-medium", {
  variants: {
    status: {
      active:   "bg-green-100 text-green-800",
      inactive: "bg-gray-100 text-gray-700",
      pending:  "bg-yellow-100 text-yellow-800",
    },
  },
  defaultVariants: { status: "active" },
})

export const StatusBadge = ({ status, ...rest }: { status?: "active" | "inactive" | "pending"; [key: string]: any }) => (
  <span className={cn(statusVariants({ status }))} {...rest} />
)

export function Page(props: any) {
  return (
    <div>
      <StatusBadge {...props.unknown} />
    </div>
  )
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)
    // Page passes spread props — StatusBadge is poisoned
    expect(useSites.components.get("/poisoned-cva.tsx#StatusBadge")?.status.type).toBe("poisoned")

    const useSiteObs = program.runUseSites(useSites)
    const syntheticObs = program.runAll()
    const allObs = [...useSiteObs, ...syntheticObs]

    const resolvableComponents = new Set(useSites.fullyResolvable.map((c) => c.key))
    // StatusBadge is NOT in resolvableComponents (it's poisoned)
    expect(resolvableComponents.has("/poisoned-cva.tsx#StatusBadge")).toBe(false)

    const hints = buildFoldHints(
      allObs,
      program.dynamicByCall,
      program.dynamicFromCall,
      cn,
      resolvableComponents,
    )

    const sf = project.getSourceFileOrThrow("/poisoned-cva.tsx")
    const rep = analyzeProject(project)
    const plans = planFile(sf, rep[0].calls, cn, hints, declaredNames(sf))

    // The site cn(statusVariants({ status })) has a dynamic `status` prop from the cva declaration.
    // Source-based conditional plan: must fire even though StatusBadge is poisoned.
    // No className passthrough — so the cvaAxes guard does NOT block this path.
    const statusPlan = [...plans.values()][0]
    expect(statusPlan.type).toBe("conditional")
    // Must NOT be keep — that is the entire point: source-based plans generalise beyond evidence
    expect(statusPlan.type).not.toBe("keep")
  })
})

describe("component-in-variable: asChild ternary resolution", () => {
  test("regression: asChild ternary resolves both branches — Button is NOT poisoned and receives a use site", () => {
    const project = new Project({ useInMemoryFileSystem: true })

    // Minimal Slot stub registered as a component
    project.createSourceFile(
      "/slot.tsx",
      `export function Slot({ className, ...props }: { className?: string; [k: string]: any }) {
  return <span className={className} {...props} />
}
`,
    )

    project.createSourceFile(
      "/button.tsx",
      `import { cn } from "tailwind-merge"
import { Slot } from "./slot"

function Button({ className, asChild = false, ...props }: { className?: string; asChild?: boolean; [k: string]: any }) {
  const Comp = asChild ? Slot : "button"
  return <Comp className={cn("px-4 py-2 rounded", className)} {...props} />
}

function Page() {
  return (
    <>
      <Button className="bg-blue-500" />
      <Button asChild className="bg-green-500"><a href="#">Link</a></Button>
    </>
  )
}

export { Button }
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)

    const buttonSummary = useSites.components.get("/button.tsx#Button")
    // Button must NOT be poisoned as component-in-variable
    expect(buttonSummary?.status.type).toBe("resolvable")

    // Slot should have received a use site from the asChild branch
    const slotSummary = useSites.components.get("/slot.tsx#Slot")
    expect(slotSummary).toBeDefined()
    // Slot appears in the component map (it has a use site from Button's asChild branch)
    // It won't be resolvable because Page also uses Button non-asChild which leaves Slot
    // with potentially no direct resolved use sites — but the key is Button is not poisoned.
  })

  test("regression: ternary with both component branches — both receive use sites", () => {
    const project = new Project({ useInMemoryFileSystem: true })

    project.createSourceFile(
      "/comps.tsx",
      `import { cn } from "tailwind-merge"

export function Primary({ className }: { className?: string }) {
  return <div className={cn("text-blue-500", className)} />
}

export function Secondary({ className }: { className?: string }) {
  return <div className={cn("text-gray-500", className)} />
}

export function Wrapper({ usePrimary }: { usePrimary: boolean }) {
  const Comp = usePrimary ? Primary : Secondary
  return <Comp className="font-bold" />
}

export function Page() {
  return (
    <>
      <Wrapper usePrimary={true} />
      <Wrapper usePrimary={false} />
    </>
  )
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)

    // Wrapper must NOT be poisoned
    const wrapperSummary = useSites.components.get("/comps.tsx#Wrapper")
    expect(wrapperSummary?.status.type).toBe("resolvable")

    // Primary and Secondary should each have a use site from Wrapper
    const primarySummary = useSites.components.get("/comps.tsx#Primary")
    const secondarySummary = useSites.components.get("/comps.tsx#Secondary")
    expect(primarySummary?.useSites.length).toBeGreaterThanOrEqual(1)
    expect(secondarySummary?.useSites.length).toBeGreaterThanOrEqual(1)
  })

  test("regression: unresolvable initializer (prop-derived component) still poisons", () => {
    const project = new Project({ useInMemoryFileSystem: true })

    project.createSourceFile(
      "/comps.tsx",
      `import { cn } from "tailwind-merge"

export function Adaptive({ as, className }: { as: React.ElementType; className?: string }) {
  const Comp = as
  return <Comp className={cn("text-base", className)} />
}

export function Page() {
  return <Adaptive as="div" className="bg-red-500" />
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)

    // as is a prop reference → Comp = as is not a ternary with resolvable branches
    // so Adaptive should still be poisoned
    const adaptiveSummary = useSites.components.get("/comps.tsx#Adaptive")
    // It may remain poisoned as component-in-variable (Comp's initializer is just `as`,
    // which is not a string literal or known component — resolveExprToComponent returns null)
    expect(adaptiveSummary?.status.type).toBe("poisoned")
  })
})

describe("transitive-rest spread classification", () => {
  test("Case A: own destructured rest with className in the same pattern does not poison", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/wrapper.tsx",
      `import { cn } from "tailwind-merge"

export function Target({ className }: { className?: string }) {
  return <div className={cn("base-a", className)} />
}

export function Wrapper({ className, ...rest }: { className?: string; [k: string]: any }) {
  return <Target className="static-class" {...rest} />
}

export function Page() {
  return <Wrapper className="bg-red-500" />
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)

    const targetSummary = useSites.components.get("/wrapper.tsx#Target")
    const wrapperSummary = useSites.components.get("/wrapper.tsx#Wrapper")

    // The {...rest} spread carries no className (destructured out of the same
    // pattern), and Target's own className is the literal "static-class".
    expect(targetSummary?.status.type).toBe("resolvable")
    expect(wrapperSummary?.status.type).toBe("resolvable")
  })

  test("Case A: derived spread object ({...rest, ...other}) still poisons", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/derived.tsx",
      `import { cn } from "tailwind-merge"

export function Target({ className }: { className?: string }) {
  return <div className={cn("base-b", className)} />
}

export function Wrapper({ className, ...rest }: { className?: string; [k: string]: any }) {
  const merged = { ...rest, cross: true }
  return <Target {...merged} />
}

export function Page() {
  return <Wrapper className="bg-blue-500" />
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)

    // merged is NOT the rest binding itself — a derived identifier must not
    // qualify for Case A and stays spread-of-unknown-origin.
    const targetSummary = useSites.components.get("/derived.tsx#Target")
    expect(targetSummary?.status.type).toBe("poisoned")
    expect(targetSummary?.status.reason).toBe("spread-of-unknown-origin")
  })

  test("Case B: whole-props forwarding resolves transitively when the parent is resolvable", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/forwarded.tsx",
      `import { cn } from "tailwind-merge"

export function Leaf({ className }: { className?: string }) {
  return <div className={cn("base-c", className)} />
}

export function Tunnel(props: { className?: string; [k: string]: any }) {
  return <Leaf {...props} />
}

export function Page() {
  return <Tunnel className="bg-green-500" />
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)

    const leafSummary = useSites.components.get("/forwarded.tsx#Leaf")
    const tunnelSummary = useSites.components.get("/forwarded.tsx#Tunnel")

    // Leaf's {...props} site is forwarded-prop from Tunnel; Tunnel's own site is
    // a literal className -> both resolve through the fixpoint.
    expect(tunnelSummary?.status.type).toBe("resolvable")
    expect(leafSummary?.status.type).toBe("resolvable")
  })

  test("Case B: whole-props forwarding stays poisoned when the parent is poisoned", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/forwarded-poisoned.tsx",
      `import { cn } from "tailwind-merge"

export function Leaf({ className }: { className?: string }) {
  return <div className={cn("base-d", className)} />
}

export function Tunnel(props: { className?: string; [k: string]: any }) {
  return <Leaf {...props} />
}

export function Page() {
  return <Tunnel {...jobs.whatever} />
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)

    const leafSummary = useSites.components.get("/forwarded-poisoned.tsx#Leaf")
    const tunnelSummary = useSites.components.get("/forwarded-poisoned.tsx#Tunnel")

    // Tunnel is poisoned at its own use site ({...jobs.whatever}), so Leaf's
    // forwarded site must NOT resolve either.
    expect(tunnelSummary?.status.type).toBe("poisoned")
    expect(leafSummary?.status.type).toBe("poisoned")
  })

  test("Group 3: parenthesized conditional object-literal spread is safe", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/conditional-spread.tsx",
      `import { cn } from "tailwind-merge"

export function EmptyState({ className }: { className?: string }) {
  return <div className={cn("base-e", className)} />
}

export function MembersList({ canEdit }: { canEdit?: boolean }) {
  return (
    <EmptyState
      className="state-text"
      {...(canEdit ? { action: { href: "/go", label: "Go" } } : {})}
    />
  )
}

export function Page() {
  return (
    <>
      <MembersList canEdit={true} />
      <MembersList canEdit={false} />
    </>
  )
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)

    const emptySummary = useSites.components.get("/conditional-spread.tsx#EmptyState")
    const membersSummary = useSites.components.get("/conditional-spread.tsx#MembersList")
    expect(membersSummary?.status.type).toBe("resolvable")
    expect(emptySummary?.status.type).toBe("resolvable")
  })

  test("transitive-rest resolution feeds the evidence plan through a two-hop chain", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/chain.tsx",
      `import { cn } from "tailwind-merge"

export function Inner({ className }: { className?: string }) {
  return <div className={cn("p-2", className)} />
}

export function Mid(props: { className?: string; [k: string]: any }) {
  return <Inner {...props} />
}

export function Outer({ className, ...rest }: { className?: string; [k: string]: any }) {
  return <Mid className={cn("m-4", className)} {...rest} />
}

export function Page() {
  return (
    <>
      <Outer className="bg-red-500" />
      <Outer className="bg-blue-500" />
    </>
  )
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)

    const outer = useSites.components.get("/chain.tsx#Outer")
    const mid = useSites.components.get("/chain.tsx#Mid")
    const inner = useSites.components.get("/chain.tsx#Inner")
    expect(outer?.status.type).toBe("resolvable")
    expect(mid?.status.type).toBe("resolvable")
    expect(inner?.status.type).toBe("resolvable")

    const useSiteObs = program.runUseSites(useSites)
    const syntheticObs = program.runAll()
    const allObs = [...useSiteObs, ...syntheticObs]

    const resolvableComponents = new Set(useSites.fullyResolvable.map((c) => c.key))
    const hints = buildFoldHints(allObs, program.dynamicByCall, program.dynamicFromCall, cn, resolvableComponents)

    const sf = project.getSourceFileOrThrow("/chain.tsx")
    const rep = analyzeProject(project)
    const plans = planFile(sf, rep[0].calls, cn, hints, declaredNames(sf))

    // Inner's cn() must now fold (evidence-based) instead of staying kept.
    const innerCall = sf
      .getDescendantsOfKind(SyntaxKind.CallExpression)
      .find((c) => c.getStartLineNumber() === 4)!
    const innerPlan = plans.get(innerCall.getStart())
    expect(innerPlan?.type).not.toBe("keep")
  })
})

describe("forwardRef / memo component unwrapping and soundness", () => {
  test("unwraps forwardRef and React.memo components without treating ref as props", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/forward-ref.tsx",
      `import React, { forwardRef, memo } from "react"
import { cn } from "tailwind-merge"

export const Card = forwardRef<HTMLDivElement, { className?: string; [k: string]: any }>(
  ({ className, ...props }, ref) => (
    <div ref={ref} {...props} className={cn("rounded-lg border", className)} />
  ),
)

export const MemoBox = memo(
  React.forwardRef<HTMLDivElement, { className?: string }>(({ className }, ref) => (
    <div ref={ref} className={cn("p-2", className)} />
  )),
)

export function Page() {
  return (
    <>
      <Card className="bg-white" />
      <Card className="shadow-sm" />
      <MemoBox className="text-sm" />
    </>
  )
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()

    const useSites = buildUseSiteIndex(program, project, null)
    expect(useSites.components.get("/forward-ref.tsx#Card")?.status.type).toBe("resolvable")
    expect(useSites.components.get("/forward-ref.tsx#MemoBox")?.status.type).toBe("resolvable")

    const allObs = [...program.runUseSites(useSites), ...program.runAll()]
    const resolvable = new Set(useSites.fullyResolvable.map((c) => c.key))
    const hints = buildFoldHints(allObs, program.dynamicByCall, program.dynamicFromCall, cn, resolvable)

    const sf = project.getSourceFileOrThrow("/forward-ref.tsx")
    const rep = analyzeProject(project)
    const plans = planFile(sf, rep[0].calls, cn, hints, declaredNames(sf))
    const planTypes = [...plans.values()].map((p) => p.type)
    expect(planTypes.every((t) => t !== "keep")).toBe(true)
  })

  test("partially-contested base is NOT folded to join (prevents silent class loss)", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/contested.tsx",
      `import { cn } from "tailwind-merge"

export function Box({ className }: { className?: string }) {
  return <div className={cn("py-4 rounded-md", className)} />
}

export function Page() {
  return (
    <>
      <Box className="py-8" />
      <Box className="text-red-500" />
    </>
  )
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()
    const useSites = buildUseSiteIndex(program, project, null)
    const allObs = [...program.runUseSites(useSites), ...program.runAll()]
    const resolvable = new Set(useSites.fullyResolvable.map((c) => c.key))
    const hints = buildFoldHints(allObs, program.dynamicByCall, program.dynamicFromCall, cn, resolvable)

    // py-4 survives in <Box className="text-red-500" /> and is dropped in <Box className="py-8" />.
    // Dropping py-4 from the base would silently break the second caller, so it must stay kept.
    expect(hints.neverDroppedTokens.has("/contested.tsx\u00004")).toBe(false)
    const sf = project.getSourceFileOrThrow("/contested.tsx")
    const rep = analyzeProject(project)
    const plans = planFile(sf, rep[0].calls, cn, hints, declaredNames(sf))
    expect([...plans.values()][0]).toEqual({ type: "keep" })
  })

  test("single-arg cn(className) with optional undefined callers folds to clsx(className)", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/single-arg.tsx",
      `import { cn } from "tailwind-merge"

export function Action({ className }: { className?: string }) {
  return <button className={cn(className)} />
}

export function Page() {
  return (
    <>
      <Action />
      <Action className="px-4" />
    </>
  )
}
`,
    )

    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()
    const useSites = buildUseSiteIndex(program, project, null)
    const allObs = [...program.runUseSites(useSites), ...program.runAll()]
    const resolvable = new Set(useSites.fullyResolvable.map((c) => c.key))
    const hints = buildFoldHints(allObs, program.dynamicByCall, program.dynamicFromCall, cn, resolvable)

    const sf = project.getSourceFileOrThrow("/single-arg.tsx")
    const rep = analyzeProject(project)
    const plans = planFile(sf, rep[0].calls, cn, hints, declaredNames(sf))
    expect([...plans.values()][0]).toEqual({ type: "join", text: "clsx(className)" })
  })
})
