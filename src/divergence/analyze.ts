import {
  Node,
  SyntaxKind,
  ts,
  type ArrowFunction,
  type CallExpression,
  type ExportAssignment,
  type FunctionDeclaration,
  type FunctionExpression,
  type JsxOpeningElement,
  type JsxSelfClosingElement,
  type Node as MorphNode,
  type ParameterDeclaration,
  type Project,
  type SourceFile,
  type Statement,
  type VariableDeclaration,
} from "ts-morph"
import { evaluatePureLookup, resolveBindingConst, type ConstValue } from "../analyzer/constExports"
import { resolveModuleSpecifier } from "../analyzer/imports"
import { isClsxPackage, isMergePackage } from "../analyzer/packages"
import { toGlobMatcher } from "../analyzer/reachability"
import type { CnFn } from "../config/loadCn"
import { samePath } from "../utils/paths"
import { UNKNOWN, clsxRaw, diffClasses, isRepresentable, isStatic, isTruthy, toJs, type Value } from "./values"

export { samePath }

export type CvaFn = (base: string, config: unknown) => (opts: Record<string, unknown>) => string

export type ObservedCall = {
  at: string
  file: string
  line: number
  raw: string
  merged: string
  dropped: string[]
  /** Per-dropped winning class from the same conflict group. */
  winners: string[]
  /** Evaluated argument values aligned to call args for passthrough attribution. */
  argValues?: unknown[]
}

export type DivergenceStats = {
  roots: number
  mergeCallsReached: number
  observations: number
  dynamicSkipped: number
  depthSkipped: number
  contextSkipped: number
}

export type DivergenceOptions = {
  cn: CnFn
  cva?: CvaFn | null
  cnModulePath: string | null
  maxDepth?: number
  maxContexts?: number
  includeFiles?: ReadonlySet<string>
}

export type ComponentFn = {
  key: string
  file: string
  name: string
  node: ArrowFunction | FunctionDeclaration | FunctionExpression
  params: ParamInfo[]
}

export type ParamInfo =
  | { kind: "props"; name: string }
  | { kind: "destructure"; name: string; default?: MorphNode }
  /** `classNameInPattern` proves `...rest` can never carry `className`/`class`. */
  | { kind: "rest"; name: string; classNameInPattern: boolean }

type ImportRef = { type: "named"; specifier: string; exportName: string } | { type: "namespace"; specifier: string }
type ExportRef = { type: "local"; name: string } | { type: "reexport"; specifier: string; exportName: string }
type ModuleValue = { node: MorphNode; state: "pending" | "evaluating" | "done"; value?: Value }

export type FileInfo = {
  file: string
  values: Map<string, ModuleValue>
  components: Map<string, ComponentFn>
  imports: Map<string, ImportRef>
  exports: Map<string, ExportRef>
  starExports: string[]
}

export type Resolved =
  | { kind: "value"; value: Value }
  | { kind: "component"; fn: ComponentFn }
  | { kind: "merge" }
  | { kind: "clsx" }
  | { kind: "cva" }
  | { kind: "namespace"; file: string }
  | { kind: "unknown" }

export type EvalCtx = {
  env: Map<string, Value>
  owner: string
  ownerKey: string
  program: DivergenceProgram
  calls: ObservedCall[]
  depth: number
  rootKey: string
  /** False for synthetic empty-context root walks; true when reached from a call site. */
  fromCallSite: boolean
}

const CMP_OPS: Partial<Record<SyntaxKind, (a: unknown, b: unknown) => boolean>> = {
  [SyntaxKind.EqualsEqualsEqualsToken]: (a, b) => a === b,
  [SyntaxKind.EqualsEqualsToken]: (a, b) => a == b, // eslint-disable-line eqeqeq
  [SyntaxKind.ExclamationEqualsEqualsToken]: (a, b) => a !== b,
  [SyntaxKind.ExclamationEqualsToken]: (a, b) => a != b, // eslint-disable-line eqeqeq
  [SyntaxKind.LessThanToken]: (a, b) => (a as number) < (b as number),
  [SyntaxKind.GreaterThanToken]: (a, b) => (a as number) > (b as number),
  [SyntaxKind.LessThanEqualsToken]: (a, b) => (a as number) <= (b as number),
  [SyntaxKind.GreaterThanEqualsToken]: (a, b) => (a as number) >= (b as number),
}

const staticTruthy = (v: Value): boolean | null => (isStatic(v) ? isTruthy(v) : null)
const isJsxNode = (n: MorphNode): boolean =>
  Node.isJsxElement(n) || Node.isJsxFragment(n) || Node.isJsxSelfClosingElement(n)

function makeCtx(
  program: DivergenceProgram,
  owner = "",
  ownerKey = "",
  calls: ObservedCall[] = [],
  depth = 0,
  rootKey = "",
  fromCallSite = false,
): EvalCtx {
  return { env: new Map(), owner, ownerKey, program, calls, depth, rootKey, fromCallSite }
}

export class DivergenceProgram {
  readonly project: Project
  readonly cn: CnFn
  readonly cva: CvaFn | null
  readonly cnModulePath: string | null
  readonly maxDepth: number
  readonly maxContexts: number
  readonly includeFiles?: ReadonlySet<string>

  private files = new Map<string, FileInfo>()
  private nodeToComponent = new Map<MorphNode, ComponentFn>()
  private compilerNodeToComponent = new Map<ts.Node, ComponentFn>()
  private resolvedSpecifiers = new Map<string, string | null>()
  private resolvedImports = new Map<string, Resolved>()
  private memo = new Map<string, ObservedCall[]>()
  private seenContexts = new Map<string, Set<string>>()
  private resolvingExports = new Set<string>()
  private _ran = false

  readonly stats: DivergenceStats = {
    roots: 0,
    mergeCallsReached: 0,
    observations: 0,
    dynamicSkipped: 0,
    depthSkipped: 0,
    contextSkipped: 0,
  }
  readonly dynamicByCall = new Map<string, number>()
  readonly dynamicFromCall = new Map<string, number>()
  readonly dynamicByRoute = new Map<string, Map<string, string>>()
  readonly renderEdges = new Map<string, Set<string>>()

  constructor(project: Project, options: DivergenceOptions) {
    this.project = project
    this.cn = options.cn
    this.cva = options.cva ?? null
    this.cnModulePath = options.cnModulePath
    this.maxDepth = options.maxDepth ?? 24
    this.maxContexts = options.maxContexts ?? 200
    this.includeFiles = options.includeFiles
  }

  getFileInfo(file: string): FileInfo | null {
    const cached = this.files.get(file)
    if (cached) return cached
    const sourceFile = this.project.getSourceFile(file)
    if (!sourceFile) return null
    const info: FileInfo = { file, values: new Map(), components: new Map(), imports: new Map(), exports: new Map(), starExports: [] }
    this.files.set(file, info)
    this.buildFile(info, sourceFile)
    return info
  }

  getComponentByNode(node: MorphNode): ComponentFn | undefined {
    return this.nodeToComponent.get(node)
  }

  getComponentByCompilerNode(node: ts.Node): ComponentFn | undefined {
    return this.compilerNodeToComponent.get(node)
  }

  private buildFile(info: FileInfo, sf: SourceFile): void {
    for (const stmt of sf.getStatements()) {
      if (Node.isImportDeclaration(stmt)) {
        const specifier = stmt.getModuleSpecifierValue()
        const def = stmt.getDefaultImport()
        if (def) info.imports.set(def.getText(), { type: "named", specifier, exportName: "default" })
        for (const named of stmt.getNamedImports()) {
          const exportName = named.getName()
          info.imports.set(named.getAliasNode()?.getText() ?? exportName, { type: "named", specifier, exportName })
        }
        const ns = stmt.getNamespaceImport()
        if (ns) info.imports.set(ns.getText(), { type: "namespace", specifier })
      } else if (Node.isVariableStatement(stmt)) {
        const exported = stmt.hasExportKeyword()
        for (const decl of stmt.getDeclarations()) {
          const name = this.recordVariableDeclaration(info, decl)
          if (exported && name) info.exports.set(name, { type: "local", name })
        }
      } else if (Node.isFunctionDeclaration(stmt)) {
        const name = stmt.getName()
        if (name) {
          this.registerComponent(info, name, stmt)
          if (stmt.hasExportKeyword()) info.exports.set(name, { type: "local", name })
        }
      } else if (Node.isExportAssignment(stmt)) {
        info.exports.set("default", { type: "local", name: this.exportedName(stmt) })
      } else if (Node.isExportDeclaration(stmt)) {
        const specifier = stmt.getModuleSpecifier()?.getLiteralValue()
        if (specifier && !stmt.hasNamedExports() && !stmt.getNamespaceExport() && !stmt.isTypeOnly()) {
          info.starExports.push(specifier)
          continue
        }
        for (const named of stmt.getNamedExports()) {
          const name = named.getName()
          info.exports.set(
            named.getAliasNode()?.getText() ?? name,
            specifier ? { type: "reexport", specifier, exportName: name } : { type: "local", name },
          )
        }
      }
    }
  }

  private exportedName(node: ExportAssignment): string {
    const expr = node.getExpression()
    const target = Node.isCallExpression(expr) ? expr.getExpression() : expr
    return Node.isIdentifier(target) ? target.getText() : ""
  }

  private recordVariableDeclaration(info: FileInfo, decl: VariableDeclaration): string | null {
    const nameNode = decl.getNameNode()
    const init = decl.getInitializer()
    if (!Node.isIdentifier(nameNode) || !init) return null
    const name = nameNode.getText()
    const fn = unwrapComponentFunction(init)
    if (fn) this.registerComponent(info, name, fn)
    else info.values.set(name, { node: init, state: "pending" })
    return name
  }

  private registerComponent(info: FileInfo, name: string, node: ArrowFunction | FunctionDeclaration | FunctionExpression): void {
    const comp: ComponentFn = { key: `${info.file}#${name}`, file: info.file, name, node, params: extractParams(node) }
    info.components.set(name, comp)
    this.nodeToComponent.set(node, comp)
    this.compilerNodeToComponent.set(node.compilerNode, comp)
  }

  private resolveSpecifier(containingFile: string, specifier: string): string | null {
    const key = `${containingFile}\u0000${specifier}`
    const cached = this.resolvedSpecifiers.get(key)
    if (cached !== undefined) return cached
    const resolved = resolveModuleSpecifier(this.project, specifier, containingFile)
    this.resolvedSpecifiers.set(key, resolved)
    return resolved
  }

  private classifyImport(specifier: string, containingFile: string, importedName?: string): "merge" | "clsx" | "cva" | null {
    if (specifier === "cn" && importedName === "clsx") return "clsx"
    if (isMergePackage(specifier)) return "merge"
    if (isClsxPackage(specifier)) return "clsx"
    if (specifier === "class-variance-authority") return "cva"
    if (this.cnModulePath) {
      const resolved = this.resolveSpecifier(containingFile, specifier)
      if (resolved && samePath(resolved, this.cnModulePath)) return "merge"
    }
    return null
  }

  resolveName(file: string, name: string): Resolved {
    const info = this.getFileInfo(file)
    if (!info) return { kind: "unknown" }
    const imp = info.imports.get(name)
    if (imp) return this.resolveImportRef(file, imp)
    if (info.values.has(name)) {
      const value = this.evalModuleValue(file, name)
      return value ? { kind: "value", value } : { kind: "unknown" }
    }
    const comp = info.components.get(name)
    return comp ? { kind: "component", fn: comp } : { kind: "unknown" }
  }

  private resolveImportRef(file: string, imp: ImportRef): Resolved {
    const cacheKey = `${file}\u0000${imp.type === "namespace" ? "*" : imp.exportName}\u0000${imp.specifier}`
    const cached = this.resolvedImports.get(cacheKey)
    if (cached) return cached

    const cache = (res: Resolved): Resolved => {
      this.resolvedImports.set(cacheKey, res)
      return res
    }
    const kind = this.classifyImport(imp.specifier, file, imp.type === "named" ? imp.exportName : undefined)
    if (kind) return cache({ kind })
    const target = this.resolveSpecifier(file, imp.specifier)
    if (!target) return cache({ kind: "unknown" })
    if (imp.type === "namespace") return cache({ kind: "namespace", file: target })
    if (this.resolvingExports.has(`${target}#${imp.exportName}`)) return { kind: "unknown" }
    const res = this.resolveExport(target, imp.exportName)
    return res.kind !== "value" ? cache(res) : res
  }

  private resolveStarExports(file: string, info: FileInfo, name: string): Resolved {
    if (name === "default" || info.starExports.length === 0) return { kind: "unknown" }
    for (const specifier of info.starExports) {
      const starTarget = this.resolveSpecifier(file, specifier)
      if (!starTarget) continue
      const resolved = this.resolveExport(starTarget, name)
      if (resolved.kind !== "unknown") return resolved
    }
    return { kind: "unknown" }
  }

  resolveExport(file: string, name: string): Resolved {
    const key = `${file}#${name}`
    if (this.resolvingExports.has(key)) return { kind: "unknown" }
    this.resolvingExports.add(key)
    try {
      const info = this.getFileInfo(file)
      if (!info) return { kind: "unknown" }
      const exp = info.exports.get(name)
      if (!exp) return this.resolveStarExports(file, info, name)
      return exp.type === "local"
        ? this.resolveName(file, exp.name)
        : this.resolveImportRef(file, { type: "named", specifier: exp.specifier, exportName: exp.exportName })
    } finally {
      this.resolvingExports.delete(key)
    }
  }

  private evalModuleValue(file: string, name: string): Value | null {
    const mv = this.getFileInfo(file)?.values.get(name)
    if (!mv) return null
    if (mv.state === "done") return mv.value ?? UNKNOWN
    if (mv.state === "evaluating") return UNKNOWN
    mv.state = "evaluating"
    try {
      return (mv.value = evalNode(mv.node, makeCtx(this), file))
    } finally {
      mv.state = "done"
    }
  }

  roots(): ComponentFn[] {
    const out: ComponentFn[] = []
    for (const info of this.files.values()) {
      if (this.includeFiles && !this.includeFiles.has(info.file)) continue
      if (this.cnModulePath && samePath(info.file, this.cnModulePath)) continue
      for (const comp of info.components.values()) out.push(comp)
    }
    return out
  }

  routeRoots(globs: string[]): ComponentFn[] {
    const matchers = globs.map(toGlobMatcher)
    return this.roots().filter((c) => matchers.some((m) => m(c.file)))
  }

  warm(includeFiles: ReadonlySet<string> | undefined = this.includeFiles): void {
    if (includeFiles) for (const fp of includeFiles) this.getFileInfo(fp)
    else for (const sf of this.project.getSourceFiles()) this.getFileInfo(sf.getFilePath())
  }

  runAll(roots: ComponentFn[] = this.roots()): ObservedCall[] {
    if (this._ran) throw new Error("DivergenceProgram.runAll(): program already ran")
    this._ran = true
    const calls: ObservedCall[] = []
    for (const comp of roots) {
      this.stats.roots++
      this.evaluateComponent(comp, new Map(), calls, 0, false, "", "")
    }
    return calls
  }

  runRoutes(roots: ComponentFn[]): Map<string, ObservedCall[]> {
    const perRoot = new Map<string, ObservedCall[]>()
    for (const comp of roots) {
      this.stats.roots++
      const calls: ObservedCall[] = []
      this.evaluateComponent(comp, new Map(), calls, 0, false, "", comp.key)
      perRoot.set(comp.key, calls)
    }
    return perRoot
  }

  /** Evaluate resolvable components at their distinct resolved use-site contexts. */
  runUseSites(useSites: { fullyResolvable: { key: string; name: string; file: string; useSites: { status: { type: string }; propContext: Map<string, Value> }[]; status: { type: string; reason?: string } }[] }): ObservedCall[] {
    const calls: ObservedCall[] = []
    for (const compSummary of useSites.fullyResolvable) {
      if (compSummary.status.type !== "resolvable") continue
      const comp = this.getFileInfo(compSummary.file)?.components.get(compSummary.name)
      if (!comp) continue
      const distinct = new Map<string, Map<string, Value>>()
      for (const site of compSummary.useSites) {
        if (site.status.type !== "resolved") continue
        const key = serializeContext(site.propContext)
        if (!distinct.has(key)) distinct.set(key, site.propContext)
      }
      if (distinct.size > this.maxContexts) {
        compSummary.status = { type: "poisoned", reason: "opaque-call" }
        continue
      }
      for (const ctx of distinct.values()) {
        this.stats.roots++
        this.evaluateComponent(comp, ctx, calls, 0, true, "", comp.key)
      }
    }
    return calls
  }

  evaluateComponent(
    comp: ComponentFn,
    context: Map<string, Value>,
    calls: ObservedCall[],
    depth: number,
    fromCallSite: boolean,
    parentKey = "",
    rootKey = "",
  ): void {
    if (depth > this.maxDepth) {
      this.stats.depthSkipped++
      return
    }
    if (parentKey && fromCallSite) {
      let set = this.renderEdges.get(parentKey)
      if (!set) this.renderEdges.set(parentKey, (set = new Set()))
      set.add(comp.key)
    }
    const contextKey = serializeContext(context)
    let seen = this.seenContexts.get(comp.key)
    if (seen && seen.size >= this.maxContexts) {
      this.stats.contextSkipped++
      return
    }
    const memoKey = `${fromCallSite ? "C" : "R"}\u0000${comp.key}\u0000${contextKey}`
    const cached = this.memo.get(memoKey)
    if (cached) {
      calls.push(...cached)
      return
    }
    if (!seen) this.seenContexts.set(comp.key, (seen = new Set()))
    seen.add(contextKey)

    const collected: ObservedCall[] = []
    const ctx = makeCtx(this, comp.name, comp.key, collected, depth + 1, rootKey, fromCallSite)
    this.applyParams(comp, context, ctx.env, fromCallSite, rootKey)
    const body = comp.node.getBody()
    if (body) evalBody(body, ctx, comp.file)
    this.memo.set(memoKey, collected)
    calls.push(...collected)
  }

  private applyParams(comp: ComponentFn, context: Map<string, Value>, env: Map<string, Value>, fromCallSite: boolean, rootKey: string): void {
    const single = comp.params.find((p) => p.kind === "props")
    if (single) {
      env.set(single.name, fromCallSite ? { kind: "object", entries: new Map(context) } : UNKNOWN)
      return
    }
    for (const p of comp.params) {
      if (p.kind !== "destructure") continue
      const bound = context.get(p.name)
      if (bound !== undefined) {
        env.set(p.name, bound)
      } else if (p.default) {
        env.set(p.name, evalNode(p.default, makeCtx(this, comp.name, comp.key, [], 0, rootKey, false), comp.file))
      } else if (fromCallSite) {
        // Omitted prop at a resolved call site ran with `undefined`.
        env.set(p.name, { kind: "undefined" })
      }
    }
  }
}

function extractParams(node: ArrowFunction | FunctionDeclaration | FunctionExpression): ParamInfo[] {
  const first = node.getParameters()[0]
  if (!first) return []
  const binding = first.getNameNode()
  if (Node.isIdentifier(binding)) return [{ kind: "props", name: binding.getText() }]
  if (!Node.isObjectBindingPattern(binding)) return []

  const params: ParamInfo[] = []
  const names: string[] = []
  let restName: string | null = null
  for (const el of binding.getElements()) {
    const nameNode = el.getNameNode()
    if (el.getDotDotDotToken()) {
      if (Node.isIdentifier(nameNode)) restName = nameNode.getText()
      continue
    }
    if (!Node.isIdentifier(nameNode)) continue
    const name = el.getPropertyNameNode()?.getText() ?? nameNode.getText()
    names.push(name)
    params.push({ kind: "destructure", name, default: el.getInitializer() })
  }
  if (restName !== null) {
    params.push({ kind: "rest", name: restName, classNameInPattern: names.includes("className") || names.includes("class") })
  }
  return params
}

/** Strip parentheses and TypeScript type-only wrappers (`as`, `<T>`, `!`, `satisfies`). */
export function unwrapExpression(node: MorphNode): MorphNode {
  let curr = node
  while (
    Node.isParenthesizedExpression(curr) ||
    Node.isAsExpression(curr) ||
    Node.isTypeAssertion(curr) ||
    Node.isNonNullExpression(curr) ||
    Node.isSatisfiesExpression(curr)
  ) {
    curr = curr.getExpression()
  }
  return curr
}

/** Return the bare identifier or property name of a call callee, or "". */
export function calleeName(callee: MorphNode): string {
  return Node.isIdentifier(callee) ? callee.getText() : Node.isPropertyAccessExpression(callee) ? callee.getName() : ""
}

/** Unwrap `forwardRef` / `memo` HOC wrappers and type assertions to reach the component function. */
function unwrapComponentFunction(node: MorphNode): ArrowFunction | FunctionExpression | null {
  const curr = unwrapExpression(node)
  if (Node.isArrowFunction(curr) || Node.isFunctionExpression(curr)) return curr
  if (Node.isCallExpression(curr)) {
    const name = calleeName(curr.getExpression())
    if (name === "forwardRef" || name === "memo") {
      const firstArg = curr.getArguments()[0]
      if (firstArg) return unwrapComponentFunction(firstArg)
    }
  }
  return null
}

function evalBody(node: MorphNode, ctx: EvalCtx, file: string): void {
  if (Node.isBlock(node)) evalStatements(node.getStatements(), ctx, file)
  else evalExprOrJsx(node, ctx, file)
}

function evalStatements(statements: Statement[], ctx: EvalCtx, file: string): void {
  for (const stmt of statements) {
    if (Node.isVariableStatement(stmt)) {
      for (const decl of stmt.getDeclarations()) {
        const name = decl.getNameNode()
        const init = decl.getInitializer()
        if (!Node.isIdentifier(name) || !init || Node.isArrowFunction(init) || Node.isFunctionExpression(init)) continue
        ctx.env.set(name.getText(), evalNode(init, ctx, file))
      }
    } else if (Node.isReturnStatement(stmt)) {
      const expr = stmt.getExpression()
      if (expr) evalExprOrJsx(expr, ctx, file)
    } else if (Node.isIfStatement(stmt)) {
      const truthy = staticTruthy(evalNode(stmt.getExpression(), ctx, file))
      if (truthy !== false) evalBody(stmt.getThenStatement(), ctx, file)
      const elseStmt = stmt.getElseStatement()
      if (truthy !== true && elseStmt) evalBody(elseStmt, ctx, file)
    } else if (Node.isExpressionStatement(stmt)) {
      evalNode(stmt.getExpression(), ctx, file)
    }
  }
}

function evalExprOrJsx(node: MorphNode, ctx: EvalCtx, file: string): void {
  if (isJsxNode(node) || Node.isJsxExpression(node)) {
    evalJsx(node, ctx, file)
  } else if (Node.isParenthesizedExpression(node)) {
    evalExprOrJsx(node.getExpression(), ctx, file)
  } else if (Node.isConditionalExpression(node)) {
    const truthy = staticTruthy(evalNode(node.getCondition(), ctx, file))
    if (truthy !== false) evalExprOrJsx(node.getWhenTrue(), ctx, file)
    if (truthy !== true) evalExprOrJsx(node.getWhenFalse(), ctx, file)
  } else if (Node.isBinaryExpression(node) && node.getOperatorToken().getKind() === SyntaxKind.AmpersandAmpersandToken) {
    if (staticTruthy(evalNode(node.getLeft(), ctx, file)) !== false) evalExprOrJsx(node.getRight(), ctx, file)
  } else if (Node.isCallExpression(node)) {
    evalCallInExpression(node, ctx, file)
  } else if (!Node.isIdentifier(node)) {
    evalNode(node, ctx, file)
  }
}

function evalCallInExpression(call: CallExpression, ctx: EvalCtx, file: string): void {
  const callee = call.getExpression()
  if (Node.isPropertyAccessExpression(callee) && callee.getName() === "map") {
    const cb = call.getArguments()[0]
    if (cb && (Node.isArrowFunction(cb) || Node.isFunctionExpression(cb))) {
      const childEnv = new Map(ctx.env)
      const p = cb.getParameters()[0]
      if (p) bindParam(p, childEnv, UNKNOWN)
      evalBody(cb.getBody(), { ...ctx, env: childEnv }, file)
    }
    return
  }
  if (Node.isIdentifier(callee)) {
    const resolved = ctx.program.resolveName(file, callee.getText())
    if (resolved.kind === "component") {
      ctx.program.evaluateComponent(resolved.fn, callContextFromArgs(resolved.fn, call.getArguments(), ctx, file), ctx.calls, ctx.depth, true, ctx.ownerKey, ctx.rootKey)
      return
    }
  }
  evalNode(call, ctx, file)
}

function callContextFromArgs(comp: ComponentFn, args: MorphNode[], ctx: EvalCtx, file: string): Map<string, Value> {
  const context = new Map<string, Value>()
  const single = comp.params.find((p) => p.kind === "props")
  if (single) {
    args.forEach((arg, i) => context.set(String(i), evalNode(arg, ctx, file)))
    return context
  }
  const destructured = comp.params.filter((p) => p.kind === "destructure")
  args.forEach((arg, i) => {
    const param = destructured[i]
    if (param) context.set(param.name, evalNode(arg, ctx, file))
  })
  return context
}

function evalJsx(node: MorphNode, ctx: EvalCtx, file: string): void {
  if (Node.isJsxElement(node)) {
    const opening = node.getOpeningElement()
    handleTag(opening.getTagNameNode(), evaluateAttributes(opening, ctx, file), node.getJsxChildren(), ctx, file)
  } else if (Node.isJsxSelfClosingElement(node)) {
    handleTag(node.getTagNameNode(), evaluateAttributes(node, ctx, file), [], ctx, file)
  } else if (Node.isJsxFragment(node)) {
    for (const child of node.getJsxChildren()) evalJsx(child, ctx, file)
  } else if (Node.isJsxExpression(node)) {
    const expr = node.getExpression()
    if (expr) evalExprOrJsx(expr, ctx, file)
  }
}

export function evaluateAttributes(
  element: JsxOpeningElement | JsxSelfClosingElement,
  ctx: EvalCtx,
  file: string,
): Map<string, Value> {
  const props = new Map<string, Value>()
  for (const attr of element.getAttributes()) {
    if (!Node.isJsxAttribute(attr)) {
      evalNode(attr.getExpression(), ctx, file)
      continue
    }
    const name = attr.getNameNode().getText()
    const init = attr.getInitializer()
    if (!init) {
      props.set(name, { kind: "bool", value: true })
    } else if (Node.isJsxExpression(init)) {
      const expr = init.getExpression()
      if (expr) props.set(name, evalValueExpression(expr, ctx, file))
    } else if (isJsxNode(init)) {
      evalJsx(init, ctx, file)
      props.set(name, UNKNOWN)
    } else {
      props.set(name, evalNode(init, ctx, file))
    }
  }
  return props
}

function evalValueExpression(expr: MorphNode, ctx: EvalCtx, file: string): Value {
  if (Node.isParenthesizedExpression(expr)) return evalValueExpression(expr.getExpression(), ctx, file)
  if (isJsxNode(expr)) {
    evalJsx(expr, ctx, file)
    return UNKNOWN
  }
  if (Node.isConditionalExpression(expr)) {
    const t = staticTruthy(evalNode(expr.getCondition(), ctx, file))
    if (t === true) return evalValueExpression(expr.getWhenTrue(), ctx, file)
    if (t === false) return evalValueExpression(expr.getWhenFalse(), ctx, file)
    evalValueExpression(expr.getWhenTrue(), ctx, file)
    evalValueExpression(expr.getWhenFalse(), ctx, file)
    return UNKNOWN
  }
  if (Node.isBinaryExpression(expr) && expr.getOperatorToken().getKind() === SyntaxKind.AmpersandAmpersandToken) {
    const left = evalNode(expr.getLeft(), ctx, file)
    const t = staticTruthy(left)
    if (t === false) return left
    if (t === true) return evalValueExpression(expr.getRight(), ctx, file)
    evalValueExpression(expr.getRight(), ctx, file)
    return UNKNOWN
  }
  return evalNode(expr, ctx, file)
}

function handleTag(tag: MorphNode, props: Map<string, Value>, children: MorphNode[], ctx: EvalCtx, file: string): void {
  let targetFn: ComponentFn | null = null
  if (Node.isPropertyAccessExpression(tag)) {
    const expr = tag.getExpression()
    if (Node.isIdentifier(expr)) {
      const resolved = ctx.program.resolveName(file, expr.getText())
      if (resolved.kind === "namespace") {
        const target = ctx.program.resolveExport(resolved.file, tag.getName())
        if (target.kind === "component") targetFn = target.fn
      }
    }
  } else if (Node.isIdentifier(tag) && !ctx.env.has(tag.getText())) {
    const resolved = ctx.program.resolveName(file, tag.getText())
    if (resolved.kind === "component") targetFn = resolved.fn
  }
  if (targetFn) evaluateChild(ctx.program, targetFn, props, ctx)
  for (const child of children) evalJsx(child, ctx, file)
}

function evaluateChild(program: DivergenceProgram, fn: ComponentFn, props: Map<string, Value>, ctx: EvalCtx): void {
  const context = new Map<string, Value>()
  if (fn.params.some((p) => p.kind === "props")) {
    for (const [k, v] of props) context.set(k, v)
  } else {
    // Only bind passed props so omitted ones trigger defaults or `undefined` in applyParams.
    for (const p of fn.params) {
      if (p.kind === "destructure" && props.has(p.name)) context.set(p.name, props.get(p.name)!)
    }
  }
  program.evaluateComponent(fn, context, ctx.calls, ctx.depth, true, ctx.ownerKey, ctx.rootKey)
}

function evalObjectLiteral(node: import("ts-morph").ObjectLiteralExpression, ctx: EvalCtx, file: string): Value {
  const entries = new Map<string, Value>()
  for (const prop of node.getProperties()) {
    if (Node.isPropertyAssignment(prop)) {
      const keyNode = prop.getNameNode()
      const init = prop.getInitializer()
      if (!init) return UNKNOWN
      let key: string
      if (Node.isComputedPropertyName(keyNode)) {
        const keyExpr = keyNode.getExpression()
        if (!keyExpr) return UNKNOWN
        const kv = evalNode(keyExpr, ctx, file)
        if (kv.kind !== "string") return UNKNOWN
        key = kv.value
      } else if (Node.isStringLiteral(keyNode) || Node.isNoSubstitutionTemplateLiteral(keyNode)) {
        key = keyNode.getLiteralValue()
      } else if (Node.isNumericLiteral(keyNode)) {
        key = String(Number(keyNode.getText()))
      } else {
        key = keyNode.getText()
      }
      const value = evalNode(init, ctx, file)
      if (!isRepresentable(value)) return UNKNOWN
      entries.set(key, value)
    } else if (Node.isShorthandPropertyAssignment(prop)) {
      const value = evalNode(prop.getNameNode(), ctx, file)
      if (!isRepresentable(value)) return UNKNOWN
      entries.set(prop.getName(), value)
    } else if (Node.isSpreadAssignment(prop)) {
      const spread = evalNode(prop.getExpression(), ctx, file)
      if (spread.kind !== "object") return UNKNOWN
      for (const [k, v] of spread.entries) entries.set(k, v)
    } else {
      return UNKNOWN
    }
  }
  return { kind: "object", entries }
}

function constValueToValue(cv: ConstValue): Value {
  if (cv.kind === "string") return { kind: "string", value: cv.value }
  const entries = new Map<string, Value>()
  for (const [k, v] of cv.entries) entries.set(k, constValueToValue(v))
  return { kind: "object", entries }
}

function evalNode(node: MorphNode, ctx: EvalCtx, file: string): Value {
  node = unwrapExpression(node)
  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) {
    return { kind: "string", value: node.getLiteralValue() }
  }
  if (Node.isTemplateExpression(node)) {
    const head = node.getHead().getLiteralText()
    const parts: string[] = head ? [head] : []
    for (const span of node.getTemplateSpans()) {
      const value = evalNode(span.getExpression(), ctx, file)
      if (!isRepresentable(value)) return UNKNOWN
      parts.push(String(toJs(value)), span.getLiteral().getLiteralText())
    }
    return { kind: "string", value: parts.join("") }
  }
  if (Node.isNumericLiteral(node)) return { kind: "number", value: node.getLiteralValue() }
  if (Node.isTrueLiteral(node)) return { kind: "bool", value: true }
  if (Node.isFalseLiteral(node)) return { kind: "bool", value: false }
  if (Node.isNullLiteral(node)) return { kind: "null" }
  if (Node.isIdentifier(node)) {
    const name = node.getText()
    if (name === "undefined") return { kind: "undefined" }
    const local = ctx.env.get(name)
    if (local !== undefined) return local
    const resolved = ctx.program.resolveName(file, name)
    if (resolved.kind === "value") return resolved.value
    if (resolved.kind === "unknown") {
      const binding = resolveBindingConst(ctx.program.project, file, name)
      if (binding && binding.value.kind !== "lookup") return constValueToValue(binding.value)
    }
    return UNKNOWN
  }
  if (Node.isPropertyAccessExpression(node)) {
    const obj = evalNode(node.getExpression(), ctx, file)
    return obj.kind === "object" ? (obj.entries.get(node.getName()) ?? { kind: "undefined" }) : UNKNOWN
  }
  if (Node.isElementAccessExpression(node)) {
    const keyNode = node.getArgumentExpression()
    if (!keyNode) return UNKNOWN
    const obj = evalNode(node.getExpression(), ctx, file)
    const key = evalNode(keyNode, ctx, file)
    return obj.kind === "object" && key.kind === "string"
      ? (obj.entries.get(key.value) ?? { kind: "undefined" })
      : UNKNOWN
  }
  if (Node.isArrayLiteralExpression(node)) {
    const items: Value[] = []
    for (const el of node.getElements()) {
      if (Node.isSpreadElement(el)) {
        const spread = evalNode(el.getExpression(), ctx, file)
        if (spread.kind !== "array") return UNKNOWN
        items.push(...spread.items)
      } else {
        items.push(evalNode(el, ctx, file))
      }
    }
    return { kind: "array", items }
  }
  if (Node.isObjectLiteralExpression(node)) return evalObjectLiteral(node, ctx, file)
  if (Node.isConditionalExpression(node)) {
    const t = staticTruthy(evalNode(node.getCondition(), ctx, file))
    if (t === true) return evalNode(node.getWhenTrue(), ctx, file)
    return t === false ? evalNode(node.getWhenFalse(), ctx, file) : UNKNOWN
  }
  if (Node.isBinaryExpression(node)) {
    const opKind = node.getOperatorToken().getKind()
    if (opKind === SyntaxKind.AmpersandAmpersandToken || opKind === SyntaxKind.BarBarToken) {
      const left = evalNode(node.getLeft(), ctx, file)
      const t = staticTruthy(left)
      const short = opKind === SyntaxKind.BarBarToken
      return t === short ? left : t === !short ? evalNode(node.getRight(), ctx, file) : UNKNOWN
    }
    const cmp = CMP_OPS[opKind]
    if (cmp) {
      const left = evalNode(node.getLeft(), ctx, file)
      const right = evalNode(node.getRight(), ctx, file)
      if (isStatic(left) && isStatic(right)) return { kind: "bool", value: cmp(toJs(left), toJs(right)) }
    }
    return UNKNOWN
  }
  if (Node.isPrefixUnaryExpression(node)) {
    const op = node.getOperatorToken()
    const value = evalNode(node.getOperand(), ctx, file)
    if (op === SyntaxKind.ExclamationToken && isStatic(value)) return { kind: "bool", value: !isTruthy(value) }
    if (op === SyntaxKind.MinusToken && value.kind === "number") return { kind: "number", value: -value.value }
    return UNKNOWN
  }
  if (Node.isCallExpression(node)) return evalCall(node, ctx, file)
  if (Node.isAwaitExpression(node)) return evalNode(node.getExpression(), ctx, file)
  return UNKNOWN
}

function evalCall(call: CallExpression, ctx: EvalCtx, file: string): Value {
  const callee = call.getExpression()
  if (!Node.isIdentifier(callee)) return UNKNOWN
  const name = callee.getText()
  const local = ctx.env.get(name)
  if (local !== undefined) return local.kind === "cva" ? evaluateCvaInvocation(local, call, ctx, file) : UNKNOWN
  const resolved = ctx.program.resolveName(file, name)
  if (resolved.kind === "merge") return evaluateMergeCall(call, ctx, file)
  if (resolved.kind === "clsx") {
    const args = call.getArguments().map((a) => evalNode(a, ctx, file))
    if (args.some((a) => !isRepresentable(a))) return UNKNOWN
    const raw = clsxRaw({ kind: "array", items: args })
    return raw === null ? UNKNOWN : { kind: "string", value: raw }
  }
  if (resolved.kind === "cva") return evaluateCvaCall(call, ctx, file)
  if (resolved.kind === "value" && resolved.value.kind === "cva") return evaluateCvaInvocation(resolved.value, call, ctx, file)
  const binding = resolveBindingConst(ctx.program.project, file, name)
  if (binding?.value.kind === "lookup") {
    const argVals: (string | undefined)[] = []
    for (const arg of call.getArguments()) {
      const evaluated = evalNode(arg, ctx, file)
      if (evaluated.kind === "string") argVals.push(evaluated.value)
      else if (evaluated.kind === "undefined") argVals.push(undefined)
      else return UNKNOWN
    }
    const result = evaluatePureLookup(binding.value, argVals)
    return result !== null ? { kind: "string", value: result } : UNKNOWN
  }
  return UNKNOWN
}

function evaluateCvaInvocation(variants: Extract<Value, { kind: "cva" }>, call: CallExpression, ctx: EvalCtx, file: string): Value {
  const optsNode = call.getArguments()[0]
  if (!optsNode) return UNKNOWN
  const js = toJs(evalNode(optsNode, ctx, file))
  if (typeof js !== "object" || js === null || Array.isArray(js)) return UNKNOWN
  return { kind: "string", value: variants.apply(js as Record<string, string>) }
}

function evaluateCvaCall(call: CallExpression, ctx: EvalCtx, file: string): Value {
  if (!ctx.program.cva) return UNKNOWN
  const [baseArg, configArg] = call.getArguments()
  if (!baseArg) return UNKNOWN
  const base = evalNode(baseArg, ctx, file)
  if (base.kind !== "string") return UNKNOWN
  const config = configArg ? toJs(evalNode(configArg, ctx, file)) : {}
  if (config === undefined) return UNKNOWN
  const variantsFn = ctx.program.cva(base.value, config)
  return { kind: "cva", apply: (opts) => String(variantsFn(opts)) }
}

function recordDynamic(ctx: EvalCtx, call: CallExpression, file: string): void {
  const key = `${file}\u0000${call.getStartLineNumber()}`
  ctx.program.dynamicByCall.set(key, (ctx.program.dynamicByCall.get(key) ?? 0) + 1)
  if (ctx.fromCallSite && ctx.rootKey) {
    ctx.program.dynamicFromCall.set(key, (ctx.program.dynamicFromCall.get(key) ?? 0) + 1)
  }
  if (ctx.rootKey) {
    let byRoute = ctx.program.dynamicByRoute.get(ctx.rootKey)
    if (!byRoute) ctx.program.dynamicByRoute.set(ctx.rootKey, (byRoute = new Map()))
    byRoute.set(key, ctx.owner)
  }
}

function evaluateMergeCall(call: CallExpression, ctx: EvalCtx, file: string): Value {
  const program = ctx.program
  program.stats.mergeCallsReached++
  const values: Value[] = []
  const jsArgs: unknown[] = []
  for (const arg of call.getArguments()) {
    const value = evalNode(arg, ctx, file)
    if (!isRepresentable(value)) {
      program.stats.dynamicSkipped++
      recordDynamic(ctx, call, file)
      return UNKNOWN
    }
    values.push(value)
    jsArgs.push(toJs(value))
  }
  const raw = clsxRaw({ kind: "array", items: values })
  if (raw === null) {
    program.stats.dynamicSkipped++
    recordDynamic(ctx, call, file)
    return UNKNOWN
  }
  const merged = program.cn(...jsArgs)
  const diff = raw !== merged ? diffClasses(raw, merged, program.cn) : { dropped: [], winners: [] }
  ctx.calls.push({ at: ctx.owner, file, line: call.getStartLineNumber(), raw, merged, dropped: diff.dropped, winners: diff.winners, argValues: jsArgs })
  program.stats.observations++
  return { kind: "string", value: merged }
}

function bindParam(p: ParameterDeclaration, env: Map<string, Value>, value: Value): void {
  const binding = p.getNameNode()
  if (Node.isIdentifier(binding)) env.set(binding.getText(), value)
  else if (Node.isObjectBindingPattern(binding)) {
    for (const el of binding.getElements()) {
      const nameNode = el.getNameNode()
      if (Node.isIdentifier(nameNode)) env.set(nameNode.getText(), UNKNOWN)
    }
  }
}

function serializeEntries(map: Map<string, Value>, kvSep: string, pairSep: string): string {
  if (map.size === 0) return ""
  if (map.size === 1) {
    const [k, v] = map.entries().next().value!
    return `${k}${kvSep}${serializeValue(v)}`
  }
  return [...map.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}${kvSep}${serializeValue(v)}`)
    .join(pairSep)
}

export function serializeContext(context: Map<string, Value>): string {
  return serializeEntries(context, "=", "\u0001")
}

function serializeValue(v: Value): string {
  switch (v.kind) {
    case "string": return `s:${v.value}`
    case "number": return `n:${v.value}`
    case "bool": return `b:${v.value}`
    case "null": return "null"
    case "undefined": return "undefined"
    case "array": return `[${v.items.map(serializeValue).join(",")}]`
    case "object": return `{${serializeEntries(v.entries, ":", ",")}}`
    case "cva": return "#cva"
    case "unknown": return "?"
  }
}
