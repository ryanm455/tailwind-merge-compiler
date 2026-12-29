import {
  Node,
  SyntaxKind,
  VariableDeclarationKind,
  type CallExpression,
  type Identifier,
  type ObjectLiteralExpression,
  type SourceFile,
  type VariableDeclaration,
} from "ts-morph"
import { clsx } from "clsx"
import { asStatic } from "../analyzer/classify"
import {
  evaluatePureLookup,
  flatStringRecord,
  lookupConstPath,
  resolveBindingConst,
  type ConstValue,
  type ExportedConst,
} from "../analyzer/constExports"
import { resolveModuleSpecifier } from "../analyzer/imports"
import type { MergeCall, StaticArg } from "../analyzer/ir"
import type { CnFn } from "../config/loadCn"
import { unwrapExpression, type ObservedCall } from "../divergence/analyze"
import { findClsxBinding } from "./elide"

/**
 * Project-wide evidence about a cn() call site, keyed `file\0line`. Built by
 * the divergence engine (all reachable render contexts) and consumed by
 * `planFile` to decide which dynamic-shaped calls are still safe to compile.
 */
export type FoldHints = {
  /** Site -> merged output, when every reached context produced the same string
   *  and the site was never deferred as dynamic. The call folds to a literal. */
  singleMerged: Map<string, string>
  /** Site -> invariant base tokens (survived in every reached observation). */
  neverDroppedTokens: Map<string, string[]>
  /** Per-site observed (merged, arg values) evidence for the passthrough
   *  collapse: when every reached context resolves `cn(base, X)` to exactly
   *  `X`, the call is replaced by `X` itself and no runtime merge remains. */
  evidence?: Map<string, { merged: string; argValues: unknown[] }[]>
  /** Sites in fully resolvable components where every reached observation had
   *  >= 2 args and `clsx(...argValues)` matched `merged` token-for-token. */
  conflictFreeCalls?: Set<string>
}

export type CompilePlan =
  | { type: "literal"; value: string }
  | { type: "passthrough"; name: string }
  | { type: "join"; text: string }
  | { type: "conditional"; text: string }
  | { type: "table"; id: string; key: string; table: Record<string, string>; fallback: string }
  | { type: "keep"; rewritten?: string }

export type DynamicAxis = {
  axisName: string
  propExpr: string
  defaultClasses: string
  nonDefaultChoices: { key: string; classes: string }[]
}

export type CvaPlanResult = {
  cvaBase: string
  staticClasses: string[]
  dynamicAxes: DynamicAxis[]
  candidates: string[]
  passthrough?: string
}

type RuntimeCondition = { text: string; whenTrue: string[]; whenFalse: string[] }
type TernaryResult = { text: string; isConditional: boolean }

export const siteKey = (file: string, line: number) => `${file}\u0000${line}`
const tokensOf = (s: string) => s.split(/\s+/).filter(Boolean)
const defaultCn: CnFn = (...args: unknown[]) => clsx(...(args as Parameters<typeof clsx>))
const clsxOf = (sourceFile: SourceFile) => findClsxBinding(sourceFile) ?? "clsx"

/** Build fold hints from divergence observations across reached render contexts. */
export function buildFoldHints(
  observations: Iterable<ObservedCall>,
  dynamicByCall: ReadonlyMap<string, number>,
  dynamicFromCall: ReadonlyMap<string, number>,
  cn: CnFn = defaultCn,
  resolvableComponents?: ReadonlySet<string>,
): FoldHints {
  const singleMerged = new Map<string, string>()
  const neverDroppedTokens = new Map<string, string[]>()
  const conflictFreeCalls = new Set<string>()
  const evidence = new Map<string, { merged: string; argValues: unknown[] }[]>()
  const bySite = new Map<string, { merged: Set<string>; obs: ObservedCall[] }>()

  for (const obs of observations) {
    const key = siteKey(obs.file, obs.line)
    let entry = bySite.get(key)
    if (!entry) bySite.set(key, (entry = { merged: new Set(), obs: [] }))
    entry.merged.add(obs.merged)
    entry.obs.push(obs)
    if (obs.argValues) {
      let ev = evidence.get(key)
      if (!ev) evidence.set(key, (ev = []))
      ev.push({ merged: obs.merged, argValues: obs.argValues })
    }
  }

  for (const [key, entry] of bySite) {
    const compKey = entry.obs[0]?.at ? `${entry.obs[0].file}#${entry.obs[0].at}` : ""
    const isResolvable = resolvableComponents ? compKey !== "" && resolvableComponents.has(compKey) : true
    // Passthrough-collapse evidence survives root-eval deferrals but is dropped
    // when a real call site deferred or the component is unresolvable.
    if (!isResolvable) {
      evidence.delete(key)
      continue
    }
    if (dynamicFromCall.has(key)) evidence.delete(key)
    if (!dynamicByCall.has(key) && entry.merged.size === 1) {
      singleMerged.set(key, [...entry.merged][0])
    }
    if (dynamicFromCall.has(key)) continue

    const allConflictFree =
      entry.obs.length > 0 &&
      entry.obs.every((o) => {
        if (!o.argValues || o.argValues.length < 2) return false
        const emitted = clsx(...(o.argValues as Parameters<typeof clsx>))
        return tokensOf(emitted).join(" ") === tokensOf(o.merged).join(" ")
      })
    if (allConflictFree) conflictFreeCalls.add(key)

    const bases = new Set(entry.obs.map((o) => (typeof o.argValues?.[0] === "string" ? o.argValues[0] : null)))
    if (bases.size !== 1 || bases.has(null)) continue
    const baseTokens = tokensOf(cn(String([...bases][0])))
    if (baseTokens.length === 0) continue

    const obsTokenSets = entry.obs.map((o) => new Set(tokensOf(o.merged)))
    const invariant = baseTokens.filter((t) => obsTokenSets.every((s) => s.has(t)))
    // Reject contested base tokens (present in some contexts, dropped in others)
    // because removing them from the base would lose them for non-overriding callers.
    const hasContested = baseTokens.some(
      (t) => obsTokenSets.some((s) => s.has(t)) && !obsTokenSets.every((s) => s.has(t)),
    )
    if (hasContested) continue

    const invariantStr = invariant.join(" ")
    const exact = entry.obs.every((o) => {
      if (!o.argValues || o.argValues.length < 2) return true
      const emitted = clsx(invariantStr, ...(o.argValues.slice(1) as Parameters<typeof clsx>))
      return tokensOf(emitted).join(" ") === tokensOf(o.merged).join(" ")
    })
    if (exact) neverDroppedTokens.set(key, invariant)
  }

  return { singleMerged, neverDroppedTokens, evidence, conflictFreeCalls }
}

/** Decide what to do with every dynamic-shaped call in a file. */
export function planFile(
  sourceFile: SourceFile,
  calls: MergeCall[],
  cn: CnFn,
  hints: FoldHints,
  existingNames: ReadonlySet<string>,
): Map<number, CompilePlan> {
  const plans = new Map<number, CompilePlan>()
  const byStart = new Map<number, CallExpression>()
  for (const c of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) byStart.set(c.getStart(), c)
  let tableId = 0
  for (const call of calls) {
    if (call.staticArgs !== null) continue
    const expr = byStart.get(call.start)
    if (!expr) continue
    const plan = planCall(sourceFile, expr, cn, hints)
    if (plan.type === "table") {
      let id = `__twmTab${tableId}`
      while (existingNames.has(id)) id = `__twmTab${++tableId}`
      tableId++
      plans.set(call.start, { ...plan, id })
    } else {
      plans.set(call.start, plan)
    }
  }
  return plans
}

/** Compile one dynamic cn() call when evidence or source enumeration proves it safe. */
export function planCall(
  sourceFile: SourceFile,
  call: CallExpression,
  cn: CnFn,
  hints: FoldHints,
): CompilePlan {
  const site = siteKey(sourceFile.getFilePath(), call.getStartLineNumber())
  const keep = (): CompilePlan => {
    const rewritten = partialFoldCall(sourceFile, call, cn)
    return rewritten ? { type: "keep", rewritten } : { type: "keep" }
  }

  // Passthrough collapse: when every reached context resolved `cn(<constant>, X)`
  // to exactly `X`, reduce to `X` (keeping the dynamic expression alive).
  const args = call.getArguments()
  const identifiers = args.filter(Node.isIdentifier)
  if (identifiers.length === 1) {
    const idx = args.indexOf(identifiers[0])
    const observed = hints.evidence?.get(site)
    if (observed && observed.length > 0) {
      const othersConstant = args.every((a, j) => {
        if (j === idx || resolveStaticArg(sourceFile, a, call) !== null) return true
        const first = observed[0].argValues[j]
        return first !== null && observed.every((e) => e.argValues[j] === first)
      })
      if (othersConstant) {
        if (observed.every((e) => typeof e.argValues[idx] === "string" && e.merged === e.argValues[idx])) {
          return { type: "passthrough", name: identifiers[0].getText() }
        }
        if (
          args.length === 1 &&
          observed.every((e) => {
            const v = e.argValues[0]
            if (v !== undefined && v !== null && typeof v !== "string" && typeof v !== "boolean") return false
            return clsx(v as Parameters<typeof clsx>[0]) === e.merged
          })
        ) {
          return { type: "join", text: `${clsxOf(sourceFile)}(${identifiers[0].getText()})` }
        }
      }
    }
  }

  const literal = hints.singleMerged.get(site)
  if (literal !== undefined) return { type: "literal", value: literal }

  const baseParts: string[] = []
  const candidates: string[] = []
  const condParts: string[] = []
  const conditions: RuntimeCondition[] = []
  const cvaAxes: DynamicAxis[] = []
  let lookup: { values: Record<string, string>; key: string } | null = null
  let passthrough: string | null = null
  let hasCva = false
  let hasStaticArg = false

  for (const arg of args) {
    const stat = resolveStaticArg(sourceFile, arg, call)
    if (stat !== null) {
      hasStaticArg = true
      baseParts.push(...renderedStatic(stat))
      continue
    }
    if (Node.isBinaryExpression(arg) && arg.getOperatorToken().getKind() === SyntaxKind.AmpersandAmpersandToken) {
      const right = resolveStaticArg(sourceFile, arg.getRight(), call)
      const left = arg.getLeft()
      if (right === null || !isSafeCondition(left)) return keep()
      condParts.push(arg.getText())
      conditions.push({ text: formatCondText(left), whenTrue: renderedStatic(right), whenFalse: [] })
      if (isTruthyArgument(right)) candidates.push(String(right))
      continue
    }
    if (Node.isConditionalExpression(arg)) {
      const whenTrueStat = resolveStaticArg(sourceFile, arg.getWhenTrue(), call)
      const whenFalseStat = resolveStaticArg(sourceFile, arg.getWhenFalse(), call)
      const cond = arg.getCondition()
      if (whenTrueStat === null || whenFalseStat === null || !isSafeCondition(cond)) return keep()
      condParts.push(arg.getText())
      conditions.push({
        text: formatCondText(cond),
        whenTrue: renderedStatic(whenTrueStat),
        whenFalse: renderedStatic(whenFalseStat),
      })
      if (isTruthyArgument(whenTrueStat)) candidates.push(String(whenTrueStat))
      if (isTruthyArgument(whenFalseStat)) candidates.push(String(whenFalseStat))
      continue
    }
    if (Node.isObjectLiteralExpression(arg)) {
      if (!planObjectLiteral(arg, baseParts, candidates, conditions, condParts)) return keep()
      continue
    }
    if (Node.isElementAccessExpression(arg)) {
      const values = resolveRecordExpr(sourceFile, arg.getExpression(), call)
      const keyExpr = arg.getArgumentExpression()
      if (!values || !keyExpr) return keep()
      lookup = { values, key: keyExpr.getText() }
      candidates.push(...Object.values(values))
      continue
    }
    if (Node.isCallExpression(arg)) {
      const cvaPlan = resolveCvaCall(sourceFile, arg)
      if (!cvaPlan) return keep()
      hasCva = true
      if (cvaPlan.passthrough) {
        if (passthrough) return keep()
        passthrough = cvaPlan.passthrough
      }
      if (cvaPlan.dynamicAxes.length > 0) {
        if (cvaPlan.cvaBase) baseParts.push(cvaPlan.cvaBase)
        baseParts.push(...cvaPlan.staticClasses)
        cvaAxes.push(...cvaPlan.dynamicAxes)
      } else if (cvaPlan.candidates.length === 1) {
        baseParts.push(cvaPlan.candidates[0])
      } else if (cvaPlan.candidates.length > 1) {
        candidates.push(...cvaPlan.candidates)
      }
      continue
    }
    if (isSafePassthrough(arg)) {
      if (passthrough) return keep()
      passthrough = arg.getText()
      continue
    }
    return keep()
  }

  if (lookup && !passthrough) {
    const base = baseParts.length > 0 ? cn(...baseParts) : ""
    const table: Record<string, string> = {}
    for (const [key, value] of Object.entries(lookup.values)) table[key] = cn(base, value)
    return { type: "table", id: "", key: lookup.key, table, fallback: base }
  }
  if (lookup) return keep()

  if (!passthrough && (conditions.length > 0 || cvaAxes.length > 0)) {
    let outcomeCount = 1 << conditions.length
    for (const axis of cvaAxes) outcomeCount *= axis.nonDefaultChoices.length + 1
    if (outcomeCount > 8) return keep()
    const combined = buildCombinedTernary(cvaAxes, conditions, baseParts, cn)
    return combined.isConditional
      ? { type: "conditional", text: combined.text }
      : { type: "literal", value: JSON.parse(combined.text) }
  }

  if (passthrough) {
    if (hasCva && hints.conflictFreeCalls?.has(site)) {
      return { type: "join", text: `${clsxOf(sourceFile)}(${args.map((a) => a.getText()).join(", ")})` }
    }
    if (cvaAxes.length > 0 || baseParts.length > 1) return keep()
    if (baseParts.length === 1 && args.length > 0 && resolveStaticArg(sourceFile, args[0], call) === null) return keep()
    const invariantTokens = hints.neverDroppedTokens.get(site)
    if (!invariantTokens) return keep()
    if (invariantTokens.length === 0) {
      return condParts.length === 0
        ? { type: "passthrough", name: passthrough }
        : { type: "join", text: `${clsxOf(sourceFile)}(${[passthrough, ...condParts].join(", ")})` }
    }
    const invariantBase = invariantTokens.join(" ")
    if (candidates.some((c) => cn(`${invariantBase} ${c}`) !== `${invariantBase} ${c}`)) return keep()
    return {
      type: "join",
      text: `${clsxOf(sourceFile)}(${[JSON.stringify(invariantBase), passthrough, ...condParts].join(", ")})`,
    }
  }

  if (candidates.length > 0) {
    const base = baseParts.length > 0 ? cn(...baseParts) : ""
    const firstMerged = cn(base, candidates[0])
    if (candidates.every((c) => cn(base, c) === firstMerged)) return { type: "literal", value: firstMerged }
  } else if (cvaAxes.length === 0 && conditions.length === 0 && (hasStaticArg || baseParts.length > 0)) {
    return { type: "literal", value: cn(...baseParts) }
  }
  return keep()
}

// Four tailwind-merge conflict groups have non-transitive overrides where a
// dynamic token to the right can drop the winner without dropping the loser.
const NON_TRANSITIVE_PAIRS: readonly [loser: RegExp, winner: RegExp][] = [
  [/^overflow-[xy]-/, /^overflow-(?:auto|hidden|clip|visible|scroll)$/],
  [
    /^(?:ordinal|slashed-zero|(?:lining|oldstyle|proportional|tabular)-nums|(?:diagonal|stacked)-fractions)$/,
    /^normal-nums$/,
  ],
  [/^translate-z-/, /^translate-none$/],
  [/^touch-(?:pan-[xy]|pinch-zoom)$/, /^touch-(?:auto|none|manipulation)$/],
]

function stripModifiers(token: string): string {
  const bare = token.slice(token.lastIndexOf(":") + 1)
  return bare.replace(/^!/, "").replace(/!$/, "")
}

function hasNonTransitiveDrop(rawTokens: string[], mergedTokens: string[]): boolean {
  const mergedSet = new Set(mergedTokens)
  const dropped = rawTokens.filter((t) => !mergedSet.has(t))
  if (dropped.length === 0) return false
  const mergedBases = mergedTokens.map(stripModifiers)
  return dropped.some((d) => {
    const db = stripModifiers(d)
    return NON_TRANSITIVE_PAIRS.some(([loser, winner]) => loser.test(db) && mergedBases.some((mb) => winner.test(mb)))
  })
}

/** Partially fold contiguous static argument runs in a kept merge call. */
function partialFoldCall(sourceFile: SourceFile, call: CallExpression, cn: CnFn): string | undefined {
  const args = call.getArguments()
  if (args.length === 0) return undefined
  const outArgs: string[] = []
  let run: StaticArg[] = []
  let runTexts: string[] = []
  let simplified = false

  const flush = (isTrailing: boolean) => {
    if (run.length === 0) return
    const merged = cn(...run)
    if (run.length >= 2 || (typeof run[0] === "string" && merged !== run[0])) {
      const rawTokens = tokensOf(clsx(...(run as Parameters<typeof clsx>)))
      if (!isTrailing && hasNonTransitiveDrop(rawTokens, tokensOf(merged))) {
        outArgs.push(...runTexts)
      } else {
        simplified = true
        if (merged !== "") outArgs.push(JSON.stringify(merged))
      }
    } else {
      outArgs.push(runTexts[0])
    }
    run = []
    runTexts = []
  }

  for (const arg of args) {
    const stat = resolveStaticArg(sourceFile, arg, call)
    if (stat !== null) {
      run.push(stat)
      runTexts.push(arg.getText())
    } else {
      flush(false)
      outArgs.push(arg.getText())
    }
  }
  flush(true)
  if (!simplified) return undefined
  return `${call.getExpression().getText()}(${outArgs.length === 0 ? '""' : outArgs.join(", ")})`
}

function buildCombinedTernary(
  cvaAxes: DynamicAxis[],
  conditions: RuntimeCondition[],
  baseParts: string[],
  cn: CnFn,
): TernaryResult {
  const wrap = (b: TernaryResult) => (b.isConditional ? `(${b.text})` : b.text)

  const evalConditions = (condIdx: number, assign: boolean[], cvaClasses: string[]): TernaryResult => {
    if (condIdx === conditions.length) {
      const parts = [...baseParts, ...cvaClasses]
      for (let i = 0; i < conditions.length; i++) {
        parts.push(...(assign[i] ? conditions[i].whenTrue : conditions[i].whenFalse))
      }
      return { text: JSON.stringify(cn(...parts)), isConditional: false }
    }
    const whenTrue = evalConditions(condIdx + 1, [...assign, true], cvaClasses)
    const whenFalse = evalConditions(condIdx + 1, [...assign, false], cvaClasses)
    if (whenTrue.text === whenFalse.text && whenTrue.isConditional === whenFalse.isConditional) return whenTrue
    return { text: `${conditions[condIdx].text} ? ${wrap(whenTrue)} : ${wrap(whenFalse)}`, isConditional: true }
  }

  const evalCva = (axisIdx: number, current: string[]): TernaryResult => {
    if (axisIdx === cvaAxes.length) return evalConditions(0, [], current)
    const axis = cvaAxes[axisIdx]
    let result = evalCva(axisIdx + 1, [...current, axis.defaultClasses])
    for (let i = axis.nonDefaultChoices.length - 1; i >= 0; i--) {
      const choice = axis.nonDefaultChoices[i]
      const whenTrue = evalCva(axisIdx + 1, [...current, choice.classes])
      if (whenTrue.text === result.text && whenTrue.isConditional === result.isConditional) continue
      result = {
        text: `${axis.propExpr} === ${JSON.stringify(choice.key)} ? ${wrap(whenTrue)} : ${wrap(result)}`,
        isConditional: true,
      }
    }
    return result
  }

  return evalCva(0, [])
}

const UNSAFE_CONDITION_KINDS = new Set<SyntaxKind>([
  SyntaxKind.CallExpression,
  SyntaxKind.NewExpression,
  SyntaxKind.YieldExpression,
  SyntaxKind.AwaitExpression,
  SyntaxKind.TaggedTemplateExpression,
  SyntaxKind.DeleteExpression,
  SyntaxKind.PostfixUnaryExpression,
  SyntaxKind.ArrowFunction,
  SyntaxKind.FunctionExpression,
  SyntaxKind.ConditionalExpression,
])

const UNSAFE_BINARY_OPS = new Set<SyntaxKind>([
  SyntaxKind.CommaToken,
  SyntaxKind.EqualsToken,
  SyntaxKind.PlusEqualsToken,
  SyntaxKind.MinusEqualsToken,
  SyntaxKind.AsteriskEqualsToken,
  SyntaxKind.SlashEqualsToken,
  SyntaxKind.PercentEqualsToken,
  SyntaxKind.AmpersandEqualsToken,
  SyntaxKind.BarEqualsToken,
  SyntaxKind.CaretEqualsToken,
  SyntaxKind.LessThanLessThanEqualsToken,
  SyntaxKind.GreaterThanGreaterThanEqualsToken,
  SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  SyntaxKind.AsteriskAsteriskEqualsToken,
  SyntaxKind.AmpersandAmpersandEqualsToken,
  SyntaxKind.BarBarEqualsToken,
  SyntaxKind.QuestionQuestionEqualsToken,
])

const EQUALITY_OPS = new Set<SyntaxKind>([
  SyntaxKind.EqualsEqualsEqualsToken,
  SyntaxKind.ExclamationEqualsEqualsToken,
  SyntaxKind.EqualsEqualsToken,
  SyntaxKind.ExclamationEqualsToken,
])

const isAtomicExprNode = (node: Node) =>
  Node.isIdentifier(node) ||
  Node.isPropertyAccessExpression(node) ||
  Node.isElementAccessExpression(node) ||
  Node.isParenthesizedExpression(node)

function isSimpleCondNode(node: Node): boolean {
  if (isAtomicExprNode(node)) return true
  if (Node.isPrefixUnaryExpression(node) && node.getOperatorToken() === SyntaxKind.ExclamationToken) {
    return isSimpleCondNode(node.getOperand())
  }
  return Node.isBinaryExpression(node) && EQUALITY_OPS.has(node.getOperatorToken().getKind())
}

const formatCondText = (node: Node) => (isSimpleCondNode(node) ? node.getText() : `(${node.getText()})`)
const isNullLiteral = (node: Node) => unwrapExpression(node).getKind() === SyntaxKind.NullKeyword

function staticPropKey(nameNode: Node): string | null {
  if (Node.isStringLiteral(nameNode) || Node.isNoSubstitutionTemplateLiteral(nameNode)) {
    return nameNode.getLiteralValue()
  }
  return Node.isIdentifier(nameNode) ? nameNode.getText() : null
}

function parseStaticStringMap(obj: ObjectLiteralExpression, rejectBooleanKeys = false): Record<string, string> | null {
  const out: Record<string, string> = {}
  for (const prop of obj.getProperties()) {
    if (!Node.isPropertyAssignment(prop)) return null
    const key = staticPropKey(prop.getNameNode())
    if (key === null || (rejectBooleanKeys && (key === "true" || key === "false"))) return null
    const init = prop.getInitializer()
    const val = init ? asStatic(init) : null
    if (typeof val !== "string") return null
    out[key] = val
  }
  return out
}

function getObjProp(obj: ObjectLiteralExpression | undefined, name: string): ObjectLiteralExpression | null | undefined {
  const prop = obj?.getProperty(name)
  if (!prop) return undefined
  if (!Node.isPropertyAssignment(prop)) return null
  return prop.getInitializerIfKind(SyntaxKind.ObjectLiteralExpression) ?? null
}

export function isSafeCondition(node: Node): boolean {
  for (const n of [node, ...node.getDescendants()]) {
    if (UNSAFE_CONDITION_KINDS.has(n.getKind())) return false
    if (Node.isPrefixUnaryExpression(n)) {
      const op = n.getOperatorToken()
      if (op === SyntaxKind.PlusPlusToken || op === SyntaxKind.MinusMinusToken) return false
    }
    if (Node.isBinaryExpression(n) && UNSAFE_BINARY_OPS.has(n.getOperatorToken().getKind())) return false
  }
  return true
}

/** Allow plain property-access chains over an identifier root (e.g. `props.className`). */
export function isSafePassthrough(node: Node): boolean {
  let curr: Node = node
  while (true) {
    if (Node.isParenthesizedExpression(curr) || Node.isPropertyAccessExpression(curr)) {
      curr = curr.getExpression()
      continue
    }
    return Node.isIdentifier(curr)
  }
}

/** Scan an object literal for static truthy keys and safe dynamic condition keys. */
export function planObjectLiteral(
  arg: ObjectLiteralExpression,
  baseParts: string[],
  candidates: string[],
  conditions: RuntimeCondition[],
  condParts: string[],
): boolean {
  for (const prop of arg.getProperties()) {
    if (!Node.isPropertyAssignment(prop)) return false
    const key = staticPropKey(prop.getNameNode())
    const init = prop.getInitializer()
    if (key === null || !init) return false
    if (isNullLiteral(init)) continue
    const value = asStatic(init)
    if (value === false || value === "" || value === 0) continue
    if (value === true || typeof value === "string" || typeof value === "number") {
      baseParts.push(key)
    } else if (value === null) {
      if (!isSafeCondition(init)) return false
      conditions.push({ text: formatCondText(init), whenTrue: [key], whenFalse: [] })
      candidates.push(key)
      condParts.push(`(${init.getText()}) && ${JSON.stringify(key)}`)
    } else {
      return false
    }
  }
  return true
}

const renderedStatic = (value: StaticArg): string[] =>
  typeof value === "boolean" || value === null || value === "" || value === 0 ? [] : [String(value)]

const isTruthyArgument = (value: StaticArg): boolean => (typeof value === "number" ? value !== 0 : Boolean(value))

function findLocalConstDecl(sourceFile: SourceFile, name: string): VariableDeclaration | undefined {
  return sourceFile
    .getVariableDeclarations()
    .find(
      (d) =>
        d.getNameNode().getText() === name &&
        d.getParentIfKind(SyntaxKind.VariableDeclarationList)?.getDeclarationKind() === VariableDeclarationKind.Const,
    )
}

function collectBindingNames(pattern: Node, out: Set<string>): void {
  if (Node.isIdentifier(pattern)) {
    out.add(pattern.getText())
  } else if (Node.isObjectBindingPattern(pattern)) {
    for (const el of pattern.getElements()) collectBindingNames(el.getNameNode(), out)
  } else if (Node.isArrayBindingPattern(pattern)) {
    for (const el of pattern.getElements()) {
      if (Node.isBindingElement(el)) collectBindingNames(el.getNameNode(), out)
    }
  }
}

function isShadowedByLocalScope(node: Node, name: string): boolean {
  for (let cur = node.getParent(); cur; cur = cur.getParent()) {
    if (Node.isSourceFile(cur)) return false
    if (
      Node.isFunctionDeclaration(cur) ||
      Node.isFunctionExpression(cur) ||
      Node.isArrowFunction(cur) ||
      Node.isMethodDeclaration(cur) ||
      Node.isGetAccessorDeclaration(cur) ||
      Node.isSetAccessorDeclaration(cur) ||
      Node.isConstructorDeclaration(cur)
    ) {
      if ((Node.isFunctionDeclaration(cur) || Node.isFunctionExpression(cur)) && cur.getName() === name) return true
      const names = new Set<string>()
      for (const param of cur.getParameters()) collectBindingNames(param.getNameNode(), names)
      if (names.has(name)) return true
      continue
    }
    if (Node.isBlock(cur) || Node.isCaseClause(cur) || Node.isDefaultClause(cur) || Node.isModuleBlock(cur)) {
      const names = new Set<string>()
      for (const stmt of cur.getStatements()) {
        if (Node.isVariableStatement(stmt)) {
          for (const decl of stmt.getDeclarations()) collectBindingNames(decl.getNameNode(), names)
        } else if (Node.isFunctionDeclaration(stmt) || Node.isClassDeclaration(stmt)) {
          const stmtName = stmt.getName()
          if (stmtName) names.add(stmtName)
        }
      }
      if (names.has(name)) return true
      continue
    }
    if (Node.isForStatement(cur) || Node.isForInStatement(cur) || Node.isForOfStatement(cur)) {
      const init = cur.getInitializer()
      if (init && Node.isVariableDeclarationList(init)) {
        const names = new Set<string>()
        for (const decl of init.getDeclarations()) collectBindingNames(decl.getNameNode(), names)
        if (names.has(name)) return true
      }
      continue
    }
    if (Node.isCatchClause(cur)) {
      const decl = cur.getVariableDeclaration()
      if (decl) {
        const names = new Set<string>()
        collectBindingNames(decl.getNameNode(), names)
        if (names.has(name)) return true
      }
    }
  }
  return false
}

function resolveBindingForNode(sourceFile: SourceFile, name: string, within?: Node): ExportedConst | null {
  if (within && isShadowedByLocalScope(within, name)) return null
  const found = resolveBindingConst(sourceFile.getProject(), sourceFile.getFilePath(), name)
  if (!found) return null
  // Module-level calls must sit after local const declarations (TDZ); calls in functions run after init.
  if (found.isLocal && found.declStart !== undefined && within && !hasScopeBoundary(within) && within.getStart() < found.declStart) {
    return null
  }
  return found.value
}

function readMemberChain(node: Node): { root: Node; keys: string[] } | null {
  const keys: string[] = []
  let curr = unwrapExpression(node)
  while (Node.isPropertyAccessExpression(curr) || Node.isElementAccessExpression(curr)) {
    if (Node.isPropertyAccessExpression(curr)) {
      keys.push(curr.getName())
    } else {
      const keyExpr = curr.getArgumentExpression()
      if (!keyExpr) return null
      const keyNode = unwrapExpression(keyExpr)
      if (!Node.isStringLiteral(keyNode) && !Node.isNoSubstitutionTemplateLiteral(keyNode)) return null
      keys.push(keyNode.getLiteralValue())
    }
    curr = unwrapExpression(curr.getExpression())
  }
  if (keys.length === 0 || !Node.isIdentifier(curr)) return null
  keys.reverse()
  return { root: curr, keys }
}

function resolveConstExpr(sourceFile: SourceFile, node: Node, within?: Node): ConstValue | null {
  const unwrapped = unwrapExpression(node)
  if (Node.isIdentifier(unwrapped)) {
    const resolved = resolveBindingForNode(sourceFile, unwrapped.getText(), within ?? unwrapped)
    return resolved && resolved.kind !== "lookup" ? resolved : null
  }
  if (Node.isPropertyAccessExpression(unwrapped) || Node.isElementAccessExpression(unwrapped)) {
    const chain = readMemberChain(unwrapped)
    if (!chain) return null
    const root = resolveBindingForNode(sourceFile, chain.root.getText(), within ?? chain.root)
    return lookupConstPath(root ?? undefined, chain.keys)
  }
  if (Node.isCallExpression(unwrapped)) {
    const callee = unwrapExpression(unwrapped.getExpression())
    if (!Node.isIdentifier(callee)) return null
    const fn = resolveBindingForNode(sourceFile, callee.getText(), within ?? callee)
    if (!fn || fn.kind !== "lookup") return null
    const argVals: (string | undefined)[] = []
    for (const arg of unwrapped.getArguments()) {
      const argUnwrapped = unwrapExpression(arg)
      if (
        (Node.isIdentifier(argUnwrapped) && argUnwrapped.getText() === "undefined") ||
        Node.isVoidExpression(argUnwrapped)
      ) {
        argVals.push(undefined)
        continue
      }
      const stat = resolveStaticArg(sourceFile, arg, within)
      if (typeof stat !== "string") return null
      argVals.push(stat)
    }
    const result = evaluatePureLookup(fn, argVals)
    return result !== null ? { kind: "string", value: result } : null
  }
  return null
}

function resolveStaticArg(sourceFile: SourceFile, node: Node, within?: Node): StaticArg | null {
  const unwrapped = unwrapExpression(node)
  const direct = asStatic(unwrapped)
  if (direct !== null) return direct
  const resolved = resolveConstExpr(sourceFile, unwrapped, within)
  if (resolved?.kind === "string") return resolved.value
  if (Node.isTemplateExpression(unwrapped)) {
    const parts: string[] = []
    const head = unwrapped.getHead().getLiteralText()
    if (head !== "") parts.push(head)
    for (const span of unwrapped.getTemplateSpans()) {
      const value = resolveStaticArg(sourceFile, span.getExpression(), within)
      if (typeof value !== "string") return null
      parts.push(value, span.getLiteral().getLiteralText())
    }
    return parts.join("")
  }
  return null
}

/** Resolve a local or imported module-scope const lookup object backing `classes[size]`. */
export function resolveObjectConst(sourceFile: SourceFile, name: string, within?: Node): Record<string, string> | null {
  const resolved = resolveBindingForNode(sourceFile, name, within)
  return flatStringRecord(resolved ?? undefined)
}

function resolveRecordExpr(sourceFile: SourceFile, expr: Node, within?: Node): Record<string, string> | null {
  const unwrapped = unwrapExpression(expr)
  if (Node.isIdentifier(unwrapped)) return resolveObjectConst(sourceFile, unwrapped.getText(), within)
  return flatStringRecord(resolveConstExpr(sourceFile, unwrapped, within) ?? undefined)
}

function resolveRelativeSourceFile(sourceFile: SourceFile, specifier: string | undefined): SourceFile | null {
  if (!specifier) return null
  const project = sourceFile.getProject()
  const resolved = resolveModuleSpecifier(project, specifier, sourceFile.getFilePath())
  if (!resolved) return null
  return project.getSourceFile(resolved) ?? null
}

function findCvaDeclaration(
  sourceFile: SourceFile,
  fnName: string,
  seen = new Set<string>(),
): VariableDeclaration | null {
  const filePath = sourceFile.getFilePath()
  if (seen.has(filePath)) return null
  seen.add(filePath)

  const local = findLocalConstDecl(sourceFile, fnName)
  if (local) return local

  for (const imp of sourceFile.getImportDeclarations()) {
    for (const named of imp.getNamedImports()) {
      if ((named.getAliasNode()?.getText() ?? named.getName()) !== fnName) continue
      const targetSf = resolveRelativeSourceFile(sourceFile, imp.getModuleSpecifierValue())
      const target = targetSf && findCvaDeclaration(targetSf, named.getName(), seen)
      if (target) return target
      break
    }
  }

  for (const exp of sourceFile.getExportDeclarations()) {
    const targetSf = resolveRelativeSourceFile(sourceFile, exp.getModuleSpecifierValue())
    if (!targetSf) continue
    for (const named of exp.getNamedExports()) {
      if ((named.getAliasNode()?.getText() ?? named.getName()) !== fnName) continue
      const target = findCvaDeclaration(targetSf, named.getName(), seen)
      if (target) return target
      break
    }
    if (!exp.hasNamedExports() && exp.getModuleSpecifier()) {
      const target = findCvaDeclaration(targetSf, fnName, seen)
      if (target) return target
    }
  }
  return null
}

const getPropInitializer = (p: Node): Node | undefined =>
  Node.isPropertyAssignment(p) ? p.getInitializer() : Node.isShorthandPropertyAssignment(p) ? p.getNameNode() : undefined

function isImportedFromCva(sourceFile: SourceFile, localName: string): boolean {
  return sourceFile.getImportDeclarations().some(
    (imp) =>
      !imp.isTypeOnly() &&
      imp.getModuleSpecifierValue() === "class-variance-authority" &&
      imp
        .getNamedImports()
        .some((sp) => !sp.isTypeOnly() && sp.getName() === "cva" && (sp.getAliasNode()?.getText() ?? sp.getName()) === localName),
  )
}

/** Resolve a local or imported `cva(...)` variant call into static/dynamic axes (<= 8 combinations). */
function resolveCvaCall(sourceFile: SourceFile, callArg: CallExpression): CvaPlanResult | null {
  const callee = callArg.getExpression()
  if (!Node.isIdentifier(callee)) return null
  const decl = findCvaDeclaration(sourceFile, callee.getText())
  const init = decl?.getInitializerIfKind(SyntaxKind.CallExpression)
  const cvaCallee = init?.getExpression()
  if (!decl || !init || !cvaCallee || !Node.isIdentifier(cvaCallee)) return null
  if (!isImportedFromCva(decl.getSourceFile(), cvaCallee.getText())) return null

  const cvaArgs = init.getArguments()
  const baseStat = cvaArgs.length > 0 ? asStatic(cvaArgs[0]) : null
  const cvaBase = typeof baseStat === "string" ? baseStat : ""

  let configObj: ObjectLiteralExpression | undefined
  if (cvaArgs.length > 1) {
    if (!Node.isObjectLiteralExpression(cvaArgs[1])) return null
    configObj = cvaArgs[1]
  }
  if (configObj?.getProperty("compoundVariants")) return null

  const variantsObj = getObjProp(configObj, "variants")
  const defaultObj = getObjProp(configObj, "defaultVariants")
  if (variantsObj === null || defaultObj === null) return null
  const defaultVariants = defaultObj ? parseStaticStringMap(defaultObj) : {}
  if (!defaultVariants) return null

  const knownVariantKeys = new Set<string>()
  const parsedAxes: { axisName: string; optionsMap: Record<string, string> }[] = []
  if (variantsObj) {
    for (const p of variantsObj.getProperties()) {
      if (!Node.isPropertyAssignment(p)) return null
      const axisName = staticPropKey(p.getNameNode())
      const axisObj = p.getInitializerIfKind(SyntaxKind.ObjectLiteralExpression)
      const optionsMap = axisObj ? parseStaticStringMap(axisObj, true) : null
      if (axisName === null || !optionsMap) return null
      knownVariantKeys.add(axisName)
      parsedAxes.push({ axisName, optionsMap })
    }
  }

  const invArgs = callArg.getArguments()
  if (invArgs.length > 1 || (invArgs.length === 1 && !Node.isObjectLiteralExpression(invArgs[0]))) return null
  const invObj = invArgs.length === 1 ? (invArgs[0] as ObjectLiteralExpression) : undefined

  let passthrough: string | undefined
  const staticClasses: string[] = []
  const invClassStatic: string[] = []
  const invProps = new Map<string, Node>()
  if (invObj) {
    let seenClassProp = false
    for (const p of invObj.getProperties()) {
      if (!Node.isPropertyAssignment(p) && !Node.isShorthandPropertyAssignment(p)) return null
      const key = staticPropKey(p.getNameNode())
      if (key === null) return null
      if (key === "className" || key === "class") {
        if (seenClassProp) return null
        seenClassProp = true
        const cnInit = getPropInitializer(p)
        if (!cnInit) return null
        const stat = asStatic(cnInit)
        if (stat !== null) invClassStatic.push(...renderedStatic(stat))
        else if (isSafePassthrough(cnInit)) passthrough = cnInit.getText()
        else return null
        continue
      }
      if (!knownVariantKeys.has(key)) return null
      invProps.set(key, p)
    }
  }

  if (!variantsObj) {
    staticClasses.push(...invClassStatic)
    return { cvaBase, staticClasses, dynamicAxes: [], candidates: [[cvaBase, ...staticClasses].filter(Boolean).join(" ")], passthrough }
  }

  const dynamicAxes: DynamicAxis[] = []
  let totalCombinations = 1
  for (const { axisName, optionsMap } of parsedAxes) {
    const defaultKey = Object.hasOwn(defaultVariants, axisName) ? defaultVariants[axisName] : undefined
    const defaultClasses = defaultKey !== undefined && Object.hasOwn(optionsMap, defaultKey) ? optionsMap[defaultKey] : ""
    const prop = invProps.get(axisName)
    if (!prop) {
      if (defaultClasses) staticClasses.push(defaultClasses)
      continue
    }
    const propInit = getPropInitializer(prop)
    if (!propInit || isNullLiteral(propInit)) return null
    const stat = asStatic(propInit)
    if (stat !== null) {
      if (typeof stat !== "string") return null
      const chosen = Object.hasOwn(optionsMap, stat) ? optionsMap[stat] : defaultClasses
      if (chosen) staticClasses.push(chosen)
      continue
    }
    if (!isSafeCondition(propInit)) return null
    const nonDefaultChoices = Object.keys(optionsMap)
      .filter((k) => k !== defaultKey)
      .map((k) => ({ key: k, classes: optionsMap[k] }))
    if (nonDefaultChoices.length === 0) {
      if (defaultClasses) staticClasses.push(defaultClasses)
      continue
    }
    totalCombinations *= nonDefaultChoices.length + 1
    if (totalCombinations > 8) return null
    const rawPropText = propInit.getText()
    dynamicAxes.push({
      axisName,
      propExpr: isAtomicExprNode(propInit) ? rawPropText : `(${rawPropText})`,
      defaultClasses,
      nonDefaultChoices,
    })
  }

  // cva appends class/className after base and variant classes so it wins conflicts.
  staticClasses.push(...invClassStatic)

  const enumerate = (idx: number, current: string[]): string[] => {
    if (idx === dynamicAxes.length) return [[cvaBase, ...staticClasses, ...current].filter(Boolean).join(" ")]
    const axis = dynamicAxes[idx]
    return [
      ...enumerate(idx + 1, [...current, axis.defaultClasses]),
      ...axis.nonDefaultChoices.flatMap((c) => enumerate(idx + 1, [...current, c.classes])),
    ]
  }
  return { cvaBase, staticClasses, dynamicAxes, candidates: enumerate(0, []), passthrough }
}

const SCOPE_BOUNDARIES = new Set<SyntaxKind>([
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.ArrowFunction,
  SyntaxKind.FunctionExpression,
  SyntaxKind.ClassDeclaration,
  SyntaxKind.ModuleDeclaration,
])

function hasScopeBoundary(node: Node): boolean {
  for (let cur = node.getParent(); cur; cur = cur.getParent()) {
    const kind = cur.getKind()
    if (kind === SyntaxKind.SourceFile) return false
    if (SCOPE_BOUNDARIES.has(kind)) return true
  }
  return false
}

/** Every identifier name in scope of a source file (for helper/table collision checks). */
export function declaredNames(sourceFile: SourceFile): Set<string> {
  const names = new Set<string>()
  for (const decl of sourceFile.getDescendants()) {
    const kind = decl.getKind()
    if (
      kind === SyntaxKind.VariableDeclaration ||
      kind === SyntaxKind.FunctionDeclaration ||
      kind === SyntaxKind.ClassDeclaration
    ) {
      const id: Identifier | undefined = (decl as { getNameNode?: () => Identifier }).getNameNode?.()
      if (id && Node.isIdentifier(id)) names.add(id.getText())
    }
  }
  for (const imp of sourceFile.getImportDeclarations()) {
    for (const sp of imp.getNamedImports()) names.add(sp.getAliasNode()?.getText() ?? sp.getName())
    const dflt = imp.getDefaultImport()
    if (dflt) names.add(dflt.getText())
    const ns = imp.getNamespaceImport()
    if (ns) names.add(ns.getText())
  }
  return names
}
