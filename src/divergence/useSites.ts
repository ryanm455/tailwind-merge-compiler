import {
  Node,
  SyntaxKind,
  ts,
  type JsxOpeningElement,
  type JsxSelfClosingElement,
  type Node as MorphNode,
  type Project,
  type SourceFile,
} from "ts-morph"
import { asStatic } from "../analyzer/classify"
import { isSafeCondition, resolveObjectConst } from "../transform/plan"
import {
  calleeName,
  evaluateAttributes,
  samePath,
  unwrapExpression,
  type ComponentFn,
  type DivergenceProgram,
  type EvalCtx,
} from "./analyze"
import type { Value } from "./values"

export type PoisonReason =
  | "forwarded-prop"
  | "template-interpolation"
  | "opaque-call"
  | "spread-of-unknown-origin"
  | "component-in-variable"
  | "component-as-prop"
  | "outside-build-scope"

export type UseSiteStatus =
  | { type: "resolved" }
  | { type: "unresolved"; reason: PoisonReason; forwardedFrom?: string }

export type UseSite = {
  file: string
  line: number
  componentKey: string
  parentKey: string
  propContext: Map<string, Value>
  status: UseSiteStatus
}

export type ComponentSummary = {
  key: string
  name: string
  file: string
  useSites: UseSite[]
  cnCalls: number
  status: { type: "resolvable" } | { type: "poisoned"; reason: PoisonReason | "no-use-sites" }
}

export type UseSiteReport = {
  totalComponents: number
  fullyResolvableCount: number
  fullyResolvableCnCalls: number
  poisonedByReason: Map<PoisonReason, { components: number; cnCalls: number }>
  noUseSitesCount: number
  noUseSitesCnCalls: number
}

export type UseSiteIndex = {
  components: Map<string, ComponentSummary>
  fullyResolvable: ComponentSummary[]
  poisoned: ComponentSummary[]
  noUseSites: ComponentSummary[]
  report: UseSiteReport
}

const ALL_POISON_REASONS: PoisonReason[] = [
  "forwarded-prop",
  "template-interpolation",
  "opaque-call",
  "spread-of-unknown-origin",
  "component-in-variable",
  "component-as-prop",
  "outside-build-scope",
]

const JSX_FILE_RE = /\.[mc]?[jt]sx$/i
const MAX_FIXPOINT_ITERATIONS = 50
const RESOLVED: UseSiteStatus = { type: "resolved" }
const unresolved = (reason: PoisonReason, forwardedFrom?: string): UseSiteStatus =>
  reason === "forwarded-prop" ? { type: "unresolved", reason, forwardedFrom } : { type: "unresolved", reason }

/**
 * Walk each SourceFile once on the raw TS AST (tracking enclosing components,
 * counting cn calls, and queuing JSX targeting known/dynamic components), wrap
 * only queued nodes via an ancestor-pruned ts-morph pass, and resolve forwarded
 * props transitively to a fixpoint.
 */
export function buildUseSiteIndex(
  program: DivergenceProgram,
  project: Project,
  cnModulePath: string | null,
  includeFiles?: ReadonlySet<string>,
): UseSiteIndex {
  const compByKey = new Map<string, ComponentSummary>()
  const internalPoison = new Map<string, PoisonReason>()
  const localVarCache = new Map<string, Map<string, ts.VariableDeclaration>>()

  for (const comp of program.roots()) {
    compByKey.set(comp.key, {
      key: comp.key,
      name: comp.name,
      file: comp.file,
      useSites: [],
      cnCalls: 0,
      status: { type: "poisoned", reason: "no-use-sites" },
    })
  }

  const getLocalVarDecl = (comp: ComponentFn, name: string): ts.VariableDeclaration | undefined => {
    let map = localVarCache.get(comp.key)
    if (!map) {
      map = new Map()
      const collect = (n: ts.Node) => {
        if (ts.isTypeNode(n)) return
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && !map!.has(n.name.text)) {
          map!.set(n.name.text, n)
        }
        ts.forEachChild(n, collect)
      }
      collect(comp.node.compilerNode)
      localVarCache.set(comp.key, map)
    }
    return map.get(name)
  }

  const recordUseSites = (
    sourceFile: SourceFile,
    element: JsxOpeningElement | JsxSelfClosingElement,
    filePath: string,
    enclosing: ComponentFn | null,
    targets: readonly ComponentFn[],
  ): void => {
    const evalCtx: EvalCtx = { env: new Map(), owner: enclosing?.name ?? "", ownerKey: enclosing?.key ?? "", program, calls: [], depth: 0, rootKey: "", fromCallSite: false }
    const propContext = evaluateAttributes(element, evalCtx, filePath)
    const status = classifyUseSite(element, enclosing, sourceFile)
    const line = element.getStartLineNumber()
    const parentKey = enclosing?.key ?? ""
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]
      compByKey.get(target.key)?.useSites.push({
        file: filePath,
        line,
        componentKey: target.key,
        parentKey,
        propContext: i === 0 ? propContext : new Map(propContext),
        status,
      })
    }
  }

  type PendingUseSite = { enclosing: ComponentFn | null; targets: readonly ComponentFn[] }
  for (const sourceFile of project.getSourceFiles()) {
    const filePath = sourceFile.getFilePath()
    if (includeFiles && !includeFiles.has(filePath)) continue
    if (cnModulePath && samePath(filePath, cnModulePath)) continue

    const isJsxFile = JSX_FILE_RE.test(filePath)
    const fileInfo = program.getFileInfo(filePath)
    if (!isJsxFile && (!fileInfo || fileInfo.components.size === 0)) continue

    const enclosingStack: ComponentFn[] = []
    const rawStack: ts.Node[] = []
    const pendingByRaw = new Map<ts.Node, PendingUseSite>()
    const neededAncestors = new Set<ts.Node>()

    const queue = (rawEl: ts.JsxOpeningElement | ts.JsxSelfClosingElement, enclosing: ComponentFn | null, targets: readonly ComponentFn[]) => {
      pendingByRaw.set(rawEl, { enclosing, targets })
      for (const a of rawStack) neededAncestors.add(a)
    }

    const visit = (raw: ts.Node): void => {
      const { kind } = raw
      if (
        kind === ts.SyntaxKind.ImportDeclaration ||
        kind === ts.SyntaxKind.ExportDeclaration ||
        kind === ts.SyntaxKind.TypeAliasDeclaration ||
        kind === ts.SyntaxKind.InterfaceDeclaration ||
        ts.isTypeNode(raw)
      ) {
        return
      }
      const pushed = program.getComponentByCompilerNode(raw)
      if (pushed) enclosingStack.push(pushed)
      rawStack.push(raw)

      if (kind === ts.SyntaxKind.CallExpression && enclosingStack.length > 0) {
        const expr = (raw as ts.CallExpression).expression
        const name = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text : ""
        if (name === "cn" || (name && cnModulePath && fileInfo?.imports.has(name) && program.resolveName(filePath, name).kind === "merge")) {
          for (const c of enclosingStack) {
            const summary = compByKey.get(c.key)
            if (summary) summary.cnCalls++
          }
        }
      } else if (isJsxFile && (kind === ts.SyntaxKind.JsxOpeningElement || kind === ts.SyntaxKind.JsxSelfClosingElement)) {
        const rawEl = raw as ts.JsxOpeningElement | ts.JsxSelfClosingElement
        const tag = rawEl.tagName
        const enclosing = enclosingStack.length > 0 ? enclosingStack[enclosingStack.length - 1] : null

        if (ts.isPropertyAccessExpression(tag)) {
          const expr = tag.expression
          let targetComp: ComponentFn | null = null
          if (ts.isIdentifier(expr) && fileInfo?.imports.has(expr.text)) {
            const resolved = program.resolveName(filePath, expr.text)
            if (resolved.kind === "namespace") {
              const target = program.resolveExport(resolved.file, tag.name.text)
              if (target.kind === "component") targetComp = target.fn
            }
          }
          if (targetComp) queue(rawEl, enclosing, [targetComp])
          else if (enclosing && isRawPropReference(expr, enclosing)) internalPoison.set(enclosing.key, "component-as-prop")
        } else if (ts.isIdentifier(tag)) {
          const tagName = tag.text
          const mayResolve = fileInfo !== null && (fileInfo.components.has(tagName) || fileInfo.imports.has(tagName))
          const resolved = mayResolve ? program.resolveName(filePath, tagName) : null
          if (resolved?.kind === "component") {
            queue(rawEl, enclosing, [resolved.fn])
          } else if (enclosing && tagName.length > 0 && tagName[0] === tagName[0].toUpperCase()) {
            if (isRawPropReference(tag, enclosing)) {
              internalPoison.set(enclosing.key, "component-as-prop")
            } else {
              const decl = getLocalVarDecl(enclosing, tagName)
              if (decl) {
                const branches = resolveComponentVariable(decl, filePath, program)
                if (branches === null) internalPoison.set(enclosing.key, "component-in-variable")
                else if (branches.length > 0) queue(rawEl, enclosing, branches)
              }
            }
          }
        }
      }

      ts.forEachChild(raw, visit)
      rawStack.pop()
      if (pushed) enclosingStack.pop()
    }

    visit(sourceFile.compilerNode)

    if (pendingByRaw.size > 0) {
      const visitMorph = (node: MorphNode): void => {
        const raw = node.compilerNode
        const pending = pendingByRaw.get(raw)
        if (pending && (Node.isJsxOpeningElement(node) || Node.isJsxSelfClosingElement(node))) {
          recordUseSites(sourceFile, node, filePath, pending.enclosing, pending.targets)
        }
        if (neededAncestors.has(raw)) node.forEachChild(visitMorph)
      }
      visitMorph(sourceFile)
    }
  }

  // Pass 0 finds directly resolvable components; subsequent passes propagate forwarded props.
  const resolvableSet = new Set<string>()
  const orderedResolvableKeys: string[] = []
  const isResolvableNow = (comp: ComponentSummary): boolean =>
    comp.useSites.every(
      (s) => s.status.type === "resolved" || (s.status.reason === "forwarded-prop" && s.status.forwardedFrom !== undefined && resolvableSet.has(s.status.forwardedFrom)),
    )

  for (let i = 0, changed = true; changed && i <= MAX_FIXPOINT_ITERATIONS; i++) {
    changed = false
    for (const [key, comp] of compByKey) {
      if (resolvableSet.has(key) || comp.useSites.length === 0 || internalPoison.has(key)) continue
      if (isResolvableNow(comp)) {
        resolvableSet.add(key)
        orderedResolvableKeys.push(key)
        changed = true
      }
    }
  }

  const fullyResolvable: ComponentSummary[] = []
  const poisoned: ComponentSummary[] = []
  const noUseSites: ComponentSummary[] = []
  const poisonedByReason = new Map<PoisonReason, { components: number; cnCalls: number }>(
    ALL_POISON_REASONS.map((r) => [r, { components: 0, cnCalls: 0 }]),
  )
  let fullyResolvableCnCalls = 0
  let noUseSitesCnCalls = 0

  for (const key of orderedResolvableKeys) {
    const comp = compByKey.get(key)!
    comp.status = { type: "resolvable" }
    fullyResolvable.push(comp)
    fullyResolvableCnCalls += comp.cnCalls
  }

  for (const [key, comp] of compByKey) {
    if (resolvableSet.has(key)) continue
    if (comp.useSites.length === 0) {
      comp.status = { type: "poisoned", reason: "no-use-sites" }
      noUseSites.push(comp)
      noUseSitesCnCalls += comp.cnCalls
      continue
    }
    const nonForwarded = comp.useSites.find(
      (s): s is UseSite & { status: Extract<UseSiteStatus, { type: "unresolved" }> } =>
        s.status.type === "unresolved" && s.status.reason !== "forwarded-prop",
    )
    const reason = internalPoison.get(key) ?? nonForwarded?.status.reason ?? "forwarded-prop"
    comp.status = { type: "poisoned", reason }
    poisoned.push(comp)
    const entry = poisonedByReason.get(reason)!
    entry.components++
    entry.cnCalls += comp.cnCalls
  }

  return {
    components: compByKey,
    fullyResolvable,
    poisoned,
    noUseSites,
    report: {
      totalComponents: compByKey.size,
      fullyResolvableCount: fullyResolvable.length,
      fullyResolvableCnCalls,
      poisonedByReason,
      noUseSitesCount: noUseSites.length,
      noUseSitesCnCalls,
    },
  }
}

export function findEnclosingComponent(element: MorphNode, _file: string, program: DivergenceProgram): ComponentFn | null {
  for (let curr: MorphNode | undefined = element.getParent(); curr; curr = curr.getParent()) {
    const comp = program.getComponentByNode(curr)
    if (comp) return comp
    if (Node.isSourceFile(curr)) break
  }
  return null
}

function unwrapRawExpression(node: ts.Node): ts.Node {
  let curr = node
  while (
    ts.isParenthesizedExpression(curr) ||
    ts.isAsExpression(curr) ||
    ts.isTypeAssertionExpression(curr) ||
    ts.isNonNullExpression(curr) ||
    ts.isSatisfiesExpression(curr)
  ) {
    curr = curr.expression
  }
  return curr
}

function isRawPropReference(node: ts.Node, parentComp: ComponentFn): boolean {
  let root: ts.Node = node
  if (ts.isPropertyAccessExpression(root)) {
    root = root.expression
    while (ts.isPropertyAccessExpression(root) || ts.isParenthesizedExpression(root)) root = root.expression
  }
  return ts.isIdentifier(root) && parentComp.params.some((p) => p.name === root.text)
}

/** Resolve a component-variable declaration to component branches; null if any branch is unresolvable. */
function resolveComponentVariable(decl: ts.VariableDeclaration, filePath: string, program: DivergenceProgram): ComponentFn[] | null {
  if (!decl.initializer) return null
  const unwrapped = unwrapRawExpression(decl.initializer)
  const branches = ts.isConditionalExpression(unwrapped) ? [unwrapped.whenTrue, unwrapped.whenFalse] : [unwrapped]
  const resolved: ComponentFn[] = []
  for (const branch of branches) {
    const comp = resolveExprToComponent(unwrapRawExpression(branch), filePath, program)
    if (comp === "host" || comp === "external") continue
    if (comp === null) return null
    resolved.push(comp)
  }
  return resolved
}

function resolveExprToComponent(expr: ts.Node, filePath: string, program: DivergenceProgram): ComponentFn | "host" | "external" | null {
  const isExternal = (name: string): boolean => {
    const imp = program.getFileInfo(filePath)?.imports.get(name)
    return imp !== undefined && !imp.specifier.startsWith(".") && !imp.specifier.startsWith("/")
  }
  if (ts.isStringLiteral(expr)) return expr.text.length > 0 && expr.text[0] === expr.text[0].toLowerCase() ? "host" : null
  if (ts.isIdentifier(expr)) {
    const r = program.resolveName(filePath, expr.text)
    if (r.kind === "component") return r.fn
    return isExternal(expr.text) ? "external" : null
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    const r = program.resolveName(filePath, expr.expression.text)
    if (r.kind === "namespace") {
      const target = program.resolveExport(r.file, expr.name.text)
      if (target.kind === "component") return target.fn
    }
    if (isExternal(expr.expression.text)) return "external"
  }
  return null
}

function isForwardedPropReference(node: MorphNode, parentComp: ComponentFn | null): boolean {
  if (!parentComp) return false
  const unwrapped = unwrapExpression(node)
  if (isRawPropReference(unwrapped.compilerNode, parentComp)) return true
  if (Node.isCallExpression(unwrapped)) {
    const name = calleeName(unwrapped.getExpression())
    if (name === "cn" || name === "clsx" || name === "cx") {
      return unwrapped.getArguments().some((a) => isForwardedPropReference(a, parentComp))
    }
  }
  return false
}

function classifyUseSite(element: JsxOpeningElement | JsxSelfClosingElement, parentComp: ComponentFn | null, sourceFile: SourceFile): UseSiteStatus {
  for (const attr of element.getAttributes()) {
    if (!Node.isJsxSpreadAttribute(attr)) continue
    const expr = unwrapExpression(attr.getExpression())
    if (Node.isObjectLiteralExpression(expr)) continue
    if (
      Node.isConditionalExpression(expr) &&
      Node.isObjectLiteralExpression(unwrapExpression(expr.getWhenTrue())) &&
      Node.isObjectLiteralExpression(unwrapExpression(expr.getWhenFalse()))
    ) {
      continue
    }
    if (parentComp && Node.isIdentifier(expr)) {
      const text = expr.getText()
      const rest = parentComp.params.find((p): p is Extract<ComponentFn["params"][number], { kind: "rest" }> => p.kind === "rest" && p.name === text)
      if (rest?.classNameInPattern) continue
      if (parentComp.params.some((p) => p.kind === "props" && p.name === text)) return unresolved("forwarded-prop", parentComp.key)
    }
    return unresolved("spread-of-unknown-origin")
  }

  const classAttr = element.getAttribute("className") ?? element.getAttribute("class")
  if (!classAttr) return RESOLVED
  if (Node.isJsxSpreadAttribute(classAttr)) return unresolved("spread-of-unknown-origin")
  if (!Node.isJsxAttribute(classAttr)) return unresolved("opaque-call")

  const init = classAttr.getInitializer()
  if (!init || Node.isStringLiteral(init) || Node.isNoSubstitutionTemplateLiteral(init)) return RESOLVED
  if (Node.isJsxExpression(init)) {
    const expr = init.getExpression()
    return expr ? classifyExpression(expr, parentComp, sourceFile) : RESOLVED
  }
  return unresolved("opaque-call")
}

function classifyExpression(expr: MorphNode, parentComp: ComponentFn | null, sourceFile: SourceFile): UseSiteStatus {
  expr = unwrapExpression(expr)
  if (asStatic(expr) !== null) return RESOLVED
  if (isForwardedPropReference(expr, parentComp)) return unresolved("forwarded-prop", parentComp?.key)

  const pickReason = (nodes: MorphNode[], extraForwarded?: MorphNode): UseSiteStatus => {
    if ((extraForwarded && isForwardedPropReference(extraForwarded, parentComp)) || nodes.some((n) => isForwardedPropReference(n, parentComp))) {
      return unresolved("forwarded-prop", parentComp?.key)
    }
    return nodes.some((n) => Node.isTemplateExpression(n)) ? unresolved("template-interpolation") : unresolved("opaque-call")
  }
  const isSafeTernary = (n: MorphNode): boolean =>
    Node.isConditionalExpression(n) && asStatic(n.getWhenTrue()) !== null && asStatic(n.getWhenFalse()) !== null && isSafeCondition(n.getCondition())

  if (Node.isBinaryExpression(expr) && expr.getOperatorToken().getKind() === SyntaxKind.AmpersandAmpersandToken) {
    const left = expr.getLeft()
    const right = expr.getRight()
    return asStatic(right) !== null && isSafeCondition(left) ? RESOLVED : pickReason([right], left)
  }
  if (Node.isConditionalExpression(expr)) {
    return isSafeTernary(expr) ? RESOLVED : pickReason([expr.getWhenTrue(), expr.getWhenFalse()])
  }
  if (Node.isObjectLiteralExpression(expr)) {
    let safe = true
    let hasForwarded = false
    for (const prop of expr.getProperties()) {
      const val = Node.isPropertyAssignment(prop) ? prop.getInitializer() : undefined
      if (!val) {
        safe = false
        break
      }
      if (isForwardedPropReference(val, parentComp)) hasForwarded = true
      else if (asStatic(val) === null && !isSafeCondition(val)) {
        safe = false
        break
      }
    }
    if (hasForwarded) return unresolved("forwarded-prop", parentComp?.key)
    if (safe) return RESOLVED
  }
  if (Node.isElementAccessExpression(expr) && Node.isIdentifier(expr.getExpression())) {
    if (resolveObjectConst(sourceFile, expr.getExpression().getText(), expr)) return RESOLVED
  }
  if (Node.isTemplateExpression(expr)) return unresolved("template-interpolation")
  if (Node.isCallExpression(expr)) {
    const name = calleeName(expr.getExpression())
    if (name === "cn" || name === "clsx" || name === "cx") {
      const unsafe = expr.getArguments().filter(
        (arg) =>
          asStatic(arg) === null &&
          !(Node.isBinaryExpression(arg) && asStatic(arg.getRight()) !== null && isSafeCondition(arg.getLeft())) &&
          !isSafeTernary(arg),
      )
      return unsafe.length === 0 ? RESOLVED : pickReason(unsafe)
    }
  }
  return unresolved("opaque-call")
}
