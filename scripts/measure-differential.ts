/**
 * Differential soundness gate for newly-eligible cn() sites.
 *
 * Un-poisoning components makes evidence-based folds newly eligible. Each such
 * site's compiled output must reproduce the runtime merge result for every
 * observed context — that `cn(emitted) === observed.merged` check is the gate
 * that catches the silent-wrong-class failure mode. The overall suite cannot,
 * because it compares against kept sites, not compiled ones.
 *
 * Usage:
 *   bun scripts/measure-differential.ts --dump <root> <cn-module>
 *       → prints the JSON site keys (`file\0line`) that compile, run against the
 *         BASELINE checkout to build the manifest
 *   bun scripts/measure-differential.ts --gate <root> <cn-module> --baseline <json>
 *       → checks every site that flipped keep → compiled against its observed
 *         runtime outputs and reports the checked pair count
 */
import path from "node:path"
import { existsSync, readFileSync } from "node:fs"
import { Project, SyntaxKind, type CallExpression, type SourceFile } from "ts-morph"
import { loadCn } from "../src/config/loadCn"
import { analyzeProject } from "../src/analyzer/analyze"
import { buildFoldHints, planFile, siteKey, declaredNames } from "../src/transform/plan"
import { DivergenceProgram, type ObservedCall } from "../src/divergence/analyze"
import { buildUseSiteIndex } from "../src/divergence/useSites"
import {
  DEFAULT_ROUTE_GLOBS,
  computeReachableFiles,
  DEFAULT_ENTRY_GLOBS,
  findEntryFiles,
  isTestFile,
} from "../src/divergence"
import { cva } from "class-variance-authority"
import clsx from "clsx"

const [modeArg, rootArg, cnArg, ...rest] = process.argv.slice(2)
const baselineArg = rest.indexOf("--baseline")
const baselineFile = baselineArg >= 0 ? rest[baselineArg + 1] : undefined
if (!rootArg || !cnArg || (modeArg !== "--dump" && modeArg !== "--gate")) {
  console.error("usage: bun scripts/measure-differential.ts <--dump|--gate> <root> <cn-module> [--baseline <json>]")
  process.exit(1)
}
const root = path.resolve(rootArg)
const cnModule = path.resolve(cnArg)
const tsConfigFilePath = path.join(root, "tsconfig.json")
const tsConfigPath = (r: string) =>
  existsSync(path.join(r, "tsconfig.app.json")) ? path.join(r, "tsconfig.app.json") : path.join(r, "tsconfig.json")

const project = new Project({ tsConfigFilePath: tsConfigPath(root) })
const allSourceFiles = project.getSourceFiles()
const entryFiles = findEntryFiles(project, DEFAULT_ENTRY_GLOBS)
const includeFiles = computeReachableFiles(
  project,
  entryFiles.length > 0 ? entryFiles : allSourceFiles.map((s) => s.getFilePath()).filter((f) => !isTestFile(f)),
)
includeFiles.add(path.resolve(cnModule))

const { fn: cn } = await loadCn(cnModule, "cn", tsConfigFilePath)

const program = new DivergenceProgram(project, { cn, cva, cnModulePath: cnModule, includeFiles })
program.warm(includeFiles)

const useSites = buildUseSiteIndex(program, project, cnModule, includeFiles)

// Same observation pipeline as analyzeDivergences: route walk → use-site walk →
// synthetic roots, then fold hints gated on resolvable components.
let routeObservations: ObservedCall[] = []
const routeRoots = program.routeRoots(DEFAULT_ROUTE_GLOBS)
if (routeRoots.length > 0) {
  const perRoot = program.runRoutes(routeRoots)
  routeObservations = [...perRoot.values()].flat()
}
const routeRooted = routeRoots.length > 0
const routeWalkDynamic = routeRooted ? new Map(program.dynamicByCall) : null

const useSiteObservations = program.runUseSites(useSites)
const syntheticObservations = program.runAll()
const allObservations = [...routeObservations, ...useSiteObservations, ...syntheticObservations]

const resolvableComponents = new Set(useSites.fullyResolvable.map((c) => c.key))
const hints = buildFoldHints(
  allObservations,
  routeWalkDynamic ?? program.dynamicByCall,
  program.dynamicFromCall,
  cn,
  resolvableComponents,
)

const reports = analyzeProject(project, {
  excludeFiles: new Set([cnModule]),
  includeFiles,
})

type FilePlans = {
  sf: SourceFile
  plans: ReturnType<typeof planFile>
  byStart: Map<number, CallExpression>
}

const perFile: FilePlans[] = []
const compiledKeys = new Set<string>()
for (const report of reports) {
  const sf = project.getSourceFile(report.file)
  if (!sf) continue
  const plans = planFile(sf, report.calls, cn, hints, declaredNames(sf))
  if (plans.size === 0) continue
  const byStart = new Map<number, CallExpression>()
  for (const c of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) byStart.set(c.getStart(), c)
  perFile.push({ sf, plans, byStart })
  for (const [start, plan] of plans) {
    if (plan.type === "keep") continue
    const callNode = byStart.get(start)
    if (callNode) compiledKeys.add(siteKey(report.file, callNode.getStartLineNumber()))
  }
}

if (modeArg === "--dump") {
  process.stdout.write(JSON.stringify([...compiledKeys]) + "\n")
  process.exit(0)
}

// ---- GATE mode ------------------------------------------------------------
const baseline = new Set<string>(JSON.parse(readFileSync(baselineFile!, "utf8")))

let newSites = 0
let checkedPairs = 0
let failures = 0
const unchecked: { key: string; type: string }[] = []

for (const { sf, plans, byStart } of perFile) {
  for (const [start, plan] of plans) {
    if (plan.type === "keep") continue
    const callNode = byStart.get(start)
    if (!callNode) continue
    const key = siteKey(sf.getFilePath(), callNode.getStartLineNumber())
    if (baseline.has(key)) continue // already compiled at baseline — covered elsewhere
    newSites++

    const siteObs = allObservations.filter((o) => o.file === sf.getFilePath() && o.line === callNode.getStartLineNumber())

    if (plan.type === "conditional" || plan.type === "table") {
      unchecked.push({ key, type: plan.type })
      continue
    }
    if (plan.type === "join" && joinHasRuntimeParts(plan.text)) {
      unchecked.push({ key, type: plan.type })
      continue
    }

    for (const obs of siteObs) {
      if (!obs.argValues || obs.argValues.length <= 1) continue
      const args = callNode.getArguments()
      let emitted: string
      if (plan.type === "literal") {
        emitted = plan.value
      } else if (plan.type === "passthrough") {
        const idx = args.findIndex((a) => a.getText() === plan.name)
        if (idx < 0 || idx >= obs.argValues.length) continue
        const v = obs.argValues[idx]
        if (typeof v !== "string") continue
        emitted = v
      } else if (plan.type === "join") {
        const invariant = hints.neverDroppedTokens?.get(key) ?? []
        const inner = plan.text.slice(plan.text.indexOf("(") + 1, plan.text.lastIndexOf(")"))
        const parts = splitTopLevel(inner)
        // parts: ["<invariant base>", <passthrough name>, ...condParts]. The
        // runtime contribution is the passthrough argument's observed value.
        const passthroughName = (parts[1] ?? "").trim()
        if (!passthroughName) continue
        const idx = args.findIndex((a) => a.getText() === passthroughName)
        if (idx < 0 || idx >= obs.argValues.length) continue
        const k = obs.argValues[idx]
        if (typeof k !== "string") continue
        emitted = clsx(invariant.join(" "), k)
        if (emitted.trim().length === 0) continue
      } else {
        continue
      }
      checkedPairs++
      if (cn(emitted) !== obs.merged) {
        failures++
        console.log(`FAIL ${key}  plan=${plan.type}  emitted=${JSON.stringify(emitted)}  merged=${JSON.stringify(obs.merged)}`)
      }
    }
  }
}

function joinHasRuntimeParts(text: string): boolean {
  if (text.includes("&&") || text.includes("?")) return true
  const inner = text.slice(text.indexOf("(") + 1, text.lastIndexOf(")"))
  return splitTopLevel(inner).length > 2
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let cur = ""
  let inString: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      cur += ch
      if (ch === inString) inString = null
      continue
    }
    if (ch === '"' || ch === "'") {
      inString = ch
      cur += ch
      continue
    }
    if (ch === "(" || ch === "[") depth++
    if (ch === ")" || ch === "]") depth--
    if (ch === "," && depth === 0) {
      parts.push(cur)
      cur = ""
      continue
    }
    cur += ch
  }
  if (cur.trim()) parts.push(cur)
  return parts
}

for (const u of unchecked) {
  console.log(`UNCHECKED (source-derived or conditional) ${u.key}  type=${u.type}`)
}

console.log(`\ncompiled sites:             ${compiledKeys.size}`)
console.log(`newly-eligible sites:       ${newSites}`)
console.log(`differential pairs checked: ${checkedPairs}`)
console.log(`differential failures:      ${failures}`)
process.exit(failures > 0 ? 1 : 0)