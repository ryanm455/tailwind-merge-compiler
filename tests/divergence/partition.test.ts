import path from "node:path"
import { describe, expect, test } from "bun:test"
import { Project } from "ts-morph"
import { cva } from "class-variance-authority"
import clsx from "clsx"
import { DivergenceProgram, type ObservedCall } from "../../src/divergence/analyze"
import { analyzeDivergences } from "../../src/divergence"
import { buildFoldHints } from "../../src/transform/plan"
import { cn } from "../../playground/src/lib/utils"

const tokensOf = (s: string) => s.split(/\s+/).filter(Boolean)

function verifyPartitionForObservations(
  observations: ObservedCall[],
  cnFn: (...args: any[]) => string,
): { sitesChecked: number; pairsChecked: number } {
  const bySite = new Map<string, ObservedCall[]>()
  for (const o of observations) {
    const key = `${o.file}\u0000${o.line}`
    const list = bySite.get(key)
    if (list) list.push(o)
    else bySite.set(key, [o])
  }

  let sitesChecked = 0
  let pairsChecked = 0

  for (const [, obs] of bySite) {
    const bases = new Set(
      obs.map((o) => (typeof o.argValues?.[0] === "string" ? o.argValues[0] : null)),
    )
    if (bases.size !== 1 || bases.has(null)) continue

    const baseStr = String([...bases][0])
    const baseTokens = tokensOf(cnFn(baseStr))
    if (baseTokens.length === 0) continue

    const invariant = baseTokens.filter((t) =>
      obs.every((o) => tokensOf(o.merged).includes(t)),
    )
    const invariantStr = invariant.join(" ")

    sitesChecked++

    for (const o of obs) {
      const kArgs = o.argValues && o.argValues.length > 1
        ? o.argValues.slice(1)
        : (o.raw.startsWith(baseStr) ? [o.raw.slice(baseStr.length).trim()] : [])

      const k = clsx(...kArgs)
      const cnResult = cnFn(invariantStr, k)
      const clsxResult = clsx(invariantStr, k)

      expect(cnResult).toBe(clsxResult)
      pairsChecked++
    }
  }

  return { sitesChecked, pairsChecked }
}

describe("differential partition test: cn(invariant, k) === clsx(invariant, k)", () => {
  test("holds over divergence-app fixture observations", async () => {
    const root = path.join(import.meta.dir, "../fixtures/divergence-app")
    const cnModule = path.join(root, "src/lib/utils.ts")
    const analysis = await analyzeDivergences({ root, cnModule })
    const { sitesChecked, pairsChecked } = verifyPartitionForObservations(
      analysis.report.divergences.concat(
        // Also include all observations from runAll
        new DivergenceProgram(new Project({ tsConfigFilePath: path.join(root, "tsconfig.json") }), {
          cn,
          cva,
          cnModulePath: cnModule,
        }).runAll(),
      ),
      cn,
    )
    expect(sitesChecked).toBeGreaterThan(0)
    expect(pairsChecked).toBeGreaterThan(0)
  })

  test("holds over complex real-world modifier scoping, !important, and bracket variants", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/components.tsx",
      `import { cn } from "tailwind-merge"
import { cva } from "class-variance-authority"

const Button = ({ className }: { className?: string }) => (
  <button className={cn("inline-flex items-center justify-center rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50 hover:bg-accent hover:text-accent-foreground h-10 px-4 py-2 bg-primary text-primary-foreground hover:bg-primary/90", className)} />
)

const Badge = ({ className }: { className?: string }) => (
  <div className={cn("inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 border-transparent bg-primary text-primary-foreground hover:bg-primary/80", className)} />
)

const ImportantCard = ({ className }: { className?: string }) => (
  <div className={cn("!p-4 rounded-xl shadow-md hover:shadow-lg [&>svg]:size-4 text-muted-foreground", className)} />
)

const DarkScoped = ({ className }: { className?: string }) => (
  <div className={cn("dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800 p-6 m-4", className)} />
)

export function Page() {
  return (
    <>
      <Button className="h-9 px-3 bg-destructive hover:bg-destructive/90" />
      <Button className="h-11 px-8 rounded-lg" />
      <Button className="hover:bg-secondary text-secondary-foreground" />
      <Button className="disabled:opacity-75" />
      <Badge className="bg-secondary text-secondary-foreground hover:bg-secondary/80" />
      <Badge className="border-red-500 text-red-500" />
      <Badge className="px-4 py-1 text-sm font-bold" />
      <ImportantCard className="p-8 shadow-xl [&>svg]:size-6 text-foreground" />
      <ImportantCard className="!p-6 rounded-2xl" />
      <DarkScoped className="dark:bg-slate-950 p-8 dark:hover:bg-slate-900" />
      <DarkScoped className="m-8 dark:text-slate-200" />
    </>
  )
}
`,
    )
    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()
    const observations = program.runAll()
    const { sitesChecked, pairsChecked } = verifyPartitionForObservations(observations, cn)
    expect(sitesChecked).toBe(4)
    expect(pairsChecked).toBe(11)
  })

  test("holds over standard UI library components (Input, Dialog, Alert, Skeleton)", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/ui-components.tsx",
      `import { cn } from "tailwind-merge"

const Input = ({ className }: { className?: string }) => (
  <input className={cn("flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50", className)} />
)

const Dialog = ({ className }: { className?: string }) => (
  <div className={cn("fixed left-[50%] top-[50%] z-50 grid w-full max-w-lg translate-x-[-50%] translate-y-[-50%] gap-4 border bg-background p-6 shadow-lg sm:rounded-lg", className)} />
)

const Alert = ({ className }: { className?: string }) => (
  <div className={cn("relative w-full rounded-lg border p-4 text-foreground bg-background", className)} />
)

const Skeleton = ({ className }: { className?: string }) => (
  <div className={cn("animate-pulse rounded-md bg-muted", className)} />
)

export function Page() {
  return (
    <>
      <Input className="h-12 border-destructive focus-visible:ring-destructive" />
      <Input className="text-base px-4 py-3" />
      <Input className="w-64 disabled:opacity-75" />
      <Dialog className="max-w-2xl p-8 border-primary" />
      <Dialog className="bg-card shadow-2xl" />
      <Alert className="border-yellow-500 bg-yellow-50 text-yellow-900 p-6" />
      <Alert className="border-destructive bg-destructive/10 text-destructive" />
      <Skeleton className="h-4 w-[250px] rounded-xl" />
      <Skeleton className="h-12 w-12 rounded-full" />
    </>
  )
}
`,
    )
    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()
    const obs = program.runAll()
    const { sitesChecked, pairsChecked } = verifyPartitionForObservations(obs, cn)
    expect(sitesChecked).toBe(4)
    expect(pairsChecked).toBe(9)
  })

  test("holds over newly-admitted partial patterns: parent className, spread props, children, and base-ui composition", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/partial-patterns.tsx",
      `import { cn } from "tailwind-merge"

// Pattern 12: className from parent
const Child12 = ({ className }: { className?: string }) => (
  <div className={cn("p-4 rounded-md text-sm", className)} />
)
const Parent12 = () => <Child12 className="p-8 font-bold" />

// Pattern 13: spread props {...rest}
const Child13 = ({ className, ...rest }: { className?: string; [key: string]: any }) => (
  <button className={cn("h-10 px-4 bg-primary", className)} {...rest} />
)
const Parent13 = () => <Child13 className="h-12 bg-secondary" disabled />

// Pattern 20: child rendered via children
const Card20 = ({ className }: { className?: string }) => (
  <div className={cn("border shadow-sm p-6", className)} />
)
const Container20 = ({ children }: { children: any }) => <div>{children}</div>
const Parent20 = () => (
  <Container20>
    <Card20 className="p-10 border-red-500" />
  </Container20>
)

// Base-ui / Headless composition patterns
const TooltipTrigger = ({ children, render }: { children?: any; render?: any }) => <div>{render ?? children}</div>
const BaseUiChild = ({ className }: { className?: string }) => (
  <span className={cn("rounded-md py-4 text-xs", className)} />
)
const Layer1 = ({ children }: { children: any }) => <div>{children}</div>
const Layer2 = ({ children }: { children: any }) => <Layer1>{children}</Layer1>
const Layer3 = ({ children }: { children: any }) => <Layer2>{children}</Layer2>

export function Page() {
  return (
    <>
      <Parent12 />
      <Parent13 />
      <Parent20 />
      <TooltipTrigger render={<BaseUiChild className="py-8 text-sm" />} />
      <TooltipTrigger>
        <BaseUiChild className="py-12 font-medium" />
      </TooltipTrigger>
      <Layer3>
        <BaseUiChild className="rounded-xl py-6" />
      </Layer3>
    </>
  )
}
`,
    )
    const program = new DivergenceProgram(project, { cn, cva, cnModulePath: null })
    program.warm()
    const obs = program.runAll()

    expect(program.dynamicByCall.size).toBeGreaterThanOrEqual(4)
    expect(program.dynamicFromCall.size).toBe(0)

    const hints = buildFoldHints(obs, program.dynamicByCall, program.dynamicFromCall, cn)
    // Child12, Child13, Card20 have zero contested tokens (every dropped base token
    // is overridden in 100% of observations). BaseUiChild has contested tokens
    // (rounded-md and text-xs survive in some contexts and are dropped in others),
    // so it is safely rejected to prevent silent class loss.
    expect(hints.neverDroppedTokens.size).toBe(3)

    const { sitesChecked, pairsChecked } = verifyPartitionForObservations(obs, cn)
    expect(sitesChecked).toBe(4)
    expect(pairsChecked).toBe(9)
  })
})

