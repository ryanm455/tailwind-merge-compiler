import { existsSync, readFileSync, statSync } from "node:fs"
import { parseSync, Visitor } from "oxc-parser"
import type { Project } from "ts-morph"
import { resolveModuleSpecifier } from "./imports"

export type ConstValue =
  | { kind: "string"; value: string }
  | { kind: "record"; entries: Map<string, ConstValue> }

export type LookupStep =
  | { kind: "param"; name: string }
  | { kind: "key"; name: string }

export type PureLookupFn = {
  kind: "lookup"
  params: { name: string; defaultValue?: string }[]
  table: Map<string, ConstValue>
  steps: LookupStep[]
}

export type ExportedConst = ConstValue | PureLookupFn

type ImportBinding = { specifier: string; exportName: string }
type ExportBinding =
  | { kind: "local"; localName: string }
  | { kind: "reexport"; specifier: string; exportName: string }

export type ModuleConstInfo = {
  locals: Map<string, ExportedConst>
  localNames: Set<string>
  declStarts: Map<string, number>
  imports: Map<string, ImportBinding>
  exports: Map<string, ExportBinding>
  starExports: string[]
}

type CacheEntry =
  | { source: string; mtimeMs?: undefined; info: ModuleConstInfo }
  | { source?: undefined; mtimeMs: number; info: ModuleConstInfo }

const projectCache = new WeakMap<Project, Map<string, CacheEntry>>()

const MAX_DEPTH = 32
const MUTATING_OBJECT_METHODS = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf"])
const MUTATING_REFLECT_METHODS = new Set(["set", "deleteProperty", "defineProperty"])

// oxc-parser returns ESTree/TS-ESTree objects with dynamic node kinds.
type AstNode = Record<string, unknown>

function isAstNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && typeof (value as AstNode).type === "string"
}

function emptyInfo(): ModuleConstInfo {
  return {
    locals: new Map(),
    localNames: new Set(),
    declStarts: new Map(),
    imports: new Map(),
    exports: new Map(),
    starExports: [],
  }
}

function unwrapAst(node: AstNode): AstNode {
  let curr = node
  while (
    curr.type === "ParenthesizedExpression" ||
    curr.type === "TSAsExpression" ||
    curr.type === "TSSatisfiesExpression" ||
    curr.type === "TSTypeAssertion" ||
    curr.type === "TSNonNullExpression" ||
    curr.type === "TSInstantiationExpression"
  ) {
    const inner = curr.expression
    if (!isAstNode(inner)) break
    curr = inner
  }
  return curr
}

function rootIdentifierName(node: unknown): string | null {
  if (!isAstNode(node)) return null
  let curr = unwrapAst(node)
  while (curr.type === "MemberExpression" || curr.type === "ChainExpression") {
    const next = curr.type === "ChainExpression" ? curr.expression : curr.object
    if (!isAstNode(next)) return null
    curr = unwrapAst(next)
  }
  return curr.type === "Identifier" && typeof curr.name === "string" ? curr.name : null
}

function collectPatternNames(pattern: unknown, out: Set<string>): void {
  if (!isAstNode(pattern)) return
  switch (pattern.type) {
    case "Identifier":
      if (typeof pattern.name === "string") out.add(pattern.name)
      break
    case "AssignmentPattern":
      collectPatternNames(pattern.left, out)
      break
    case "RestElement":
      collectPatternNames(pattern.argument, out)
      break
    case "ArrayPattern":
      if (Array.isArray(pattern.elements)) {
        for (const el of pattern.elements) collectPatternNames(el, out)
      }
      break
    case "ObjectPattern":
      if (Array.isArray(pattern.properties)) {
        for (const prop of pattern.properties) {
          if (!isAstNode(prop)) continue
          if (prop.type === "RestElement") collectPatternNames(prop.argument, out)
          else if (prop.type === "Property") collectPatternNames(prop.value, out)
        }
      }
      break
  }
}

function readStaticStringNode(node: AstNode): string | null {
  if (node.type === "Literal" && typeof node.value === "string") return node.value
  if (
    node.type === "TemplateLiteral" &&
    Array.isArray(node.expressions) &&
    node.expressions.length === 0 &&
    Array.isArray(node.quasis) &&
    node.quasis.length === 1
  ) {
    const quasi = node.quasis[0] as AstNode | undefined
    const val = quasi?.value as AstNode | undefined
    return typeof val?.cooked === "string" ? val.cooked : null
  }
  return null
}

function readPropertyKey(prop: AstNode): string | null {
  const key = prop.key
  if (!isAstNode(key)) return null
  if (prop.computed === true) return readStaticStringNode(unwrapAst(key))
  if (key.type === "Identifier" && typeof key.name === "string") return key.name
  return readStaticStringNode(key)
}

function isPureFunctionNode(node: AstNode): boolean {
  return (
    (node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression") &&
    node.async !== true &&
    node.generator !== true
  )
}

function collectMutatedNames(program: Parameters<Visitor["visit"]>[0]): Set<string> {
  const mutated = new Set<string>()
  const markTarget = (target: unknown) => {
    const root = rootIdentifierName(target)
    if (root) {
      mutated.add(root)
    } else {
      collectPatternNames(target, mutated)
    }
  }

  new Visitor({
    AssignmentExpression(node) {
      markTarget(node.left)
    },
    UpdateExpression(node) {
      markTarget(node.argument)
    },
    UnaryExpression(node) {
      if (node.operator === "delete") markTarget(node.argument)
    },
    CallExpression(node) {
      const callee = unwrapAst(node.callee as unknown as AstNode)
      if (callee.type !== "MemberExpression" || callee.computed === true) return
      const obj = isAstNode(callee.object) ? unwrapAst(callee.object) : null
      const prop = isAstNode(callee.property) ? callee.property : null
      if (!obj || obj.type !== "Identifier" || !prop || prop.type !== "Identifier") return
      const objName = obj.name
      const propName = prop.name
      if (
        typeof propName === "string" &&
        ((objName === "Object" && MUTATING_OBJECT_METHODS.has(propName)) ||
          (objName === "Reflect" && MUTATING_REFLECT_METHODS.has(propName))) &&
        node.arguments.length > 0
      ) {
        const firstRoot = rootIdentifierName(node.arguments[0])
        if (firstRoot) mutated.add(firstRoot)
      }
    },
  }).visit(program)

  return mutated
}

/**
 * Parse `source` with `oxc-parser` and extract immutable module-level `const`
 * string literals, nested string records, pure-lookup helper functions, and
 * import/export edges.
 */
export function extractFileConstExports(source: string, filePath: string): ModuleConstInfo {
  const parsed = parseSync(filePath, source, { sourceType: "unambiguous" })
  if (parsed.errors.length > 0) return emptyInfo()

  const info = emptyInfo()
  const mutated = collectMutatedNames(parsed.program)
  const constInits = new Map<string, { init: AstNode; start: number }>()
  const fnNodes = new Map<string, { fn: AstNode; start: number }>()
  const duplicateNames = new Set<string>()
  const aliasEdges = new Map<string, string[]>()

  const recordCandidateName = (name: string) => {
    if (constInits.has(name) || fnNodes.has(name)) {
      duplicateNames.add(name)
      constInits.delete(name)
      fnNodes.delete(name)
      return false
    }
    if (duplicateNames.has(name)) return false
    return true
  }

  const recordStatement = (rawStmt: unknown) => {
    if (!isAstNode(rawStmt)) return
    const stmt =
      rawStmt.type === "ExportNamedDeclaration" && isAstNode(rawStmt.declaration)
        ? rawStmt.declaration
        : rawStmt

    if (stmt.type === "VariableDeclaration" && Array.isArray(stmt.declarations)) {
      const isConst = stmt.kind === "const"
      for (const rawDecl of stmt.declarations) {
        if (!isAstNode(rawDecl)) continue
        collectPatternNames(rawDecl.id, info.localNames)
        if (!isConst || !isAstNode(rawDecl.id) || rawDecl.id.type !== "Identifier") continue
        const name = rawDecl.id.name
        if (typeof name !== "string" || !isAstNode(rawDecl.init)) continue
        const aliasRoot = rootIdentifierName(rawDecl.init)
        if (aliasRoot && aliasRoot !== name) {
          let targets = aliasEdges.get(name)
          if (!targets) aliasEdges.set(name, (targets = []))
          targets.push(aliasRoot)
        }
        if (!recordCandidateName(name)) continue
        const start = typeof rawDecl.start === "number" ? rawDecl.start : 0
        const init = unwrapAst(rawDecl.init)
        if (isPureFunctionNode(init)) {
          fnNodes.set(name, { fn: init, start })
        } else {
          constInits.set(name, { init, start })
        }
      }
    } else if (stmt.type === "FunctionDeclaration") {
      if (isAstNode(stmt.id) && typeof stmt.id.name === "string") {
        const name = stmt.id.name
        info.localNames.add(name)
        if (isPureFunctionNode(stmt) && recordCandidateName(name)) {
          const start = typeof stmt.start === "number" ? stmt.start : 0
          fnNodes.set(name, { fn: stmt, start })
        }
      }
    } else if (stmt.type === "ClassDeclaration" || stmt.type === "TSEnumDeclaration") {
      if (isAstNode(stmt.id) && typeof stmt.id.name === "string") {
        info.localNames.add(stmt.id.name)
      }
    }
  }

  for (const stmt of parsed.program.body) recordStatement(stmt)

  // Propagate mutation taint backwards through simple aliases (e.g. `const sub = table.default; sub.x = "y"`).
  const queue = [...mutated]
  while (queue.length > 0) {
    const name = queue.pop()!
    const targets = aliasEdges.get(name)
    if (!targets) continue
    for (const target of targets) {
      if (!mutated.has(target)) {
        mutated.add(target)
        queue.push(target)
      }
    }
  }

  for (const imp of parsed.module.staticImports) {
    const specifier = imp.moduleRequest.value
    for (const entry of imp.entries) {
      if (entry.isType) continue
      const localName = entry.localName.value
      if (!localName) continue
      if (entry.importName.kind === "Name" && entry.importName.name) {
        info.imports.set(localName, { specifier, exportName: entry.importName.name })
      } else if (entry.importName.kind === "Default") {
        info.imports.set(localName, { specifier, exportName: "default" })
      }
    }
  }

  for (const exp of parsed.module.staticExports) {
    for (const entry of exp.entries) {
      if (entry.isType) continue
      if (entry.moduleRequest) {
        const specifier = entry.moduleRequest.value
        if (entry.importName.kind === "AllButDefault") {
          info.starExports.push(specifier)
        } else if (
          entry.importName.kind === "Name" &&
          entry.importName.name &&
          entry.exportName.kind === "Name" &&
          entry.exportName.name
        ) {
          info.exports.set(entry.exportName.name, {
            kind: "reexport",
            specifier,
            exportName: entry.importName.name,
          })
        }
      } else if (
        entry.exportName.kind === "Name" &&
        entry.exportName.name &&
        entry.localName.kind === "Name" &&
        entry.localName.name
      ) {
        info.exports.set(entry.exportName.name, {
          kind: "local",
          localName: entry.localName.name,
        })
      }
    }
  }

  const resolvedConsts = new Map<string, ConstValue | null>()
  const resolving = new Set<string>()

  const resolveLocalConst = (name: string, depth: number): ConstValue | null => {
    if (depth > MAX_DEPTH || mutated.has(name) || resolving.has(name)) return null
    if (resolvedConsts.has(name)) return resolvedConsts.get(name)!
    const entry = constInits.get(name)
    if (!entry) return null
    resolving.add(name)
    try {
      const value = evalConstNode(entry.init, depth + 1)
      resolvedConsts.set(name, value)
      if (value) {
        info.locals.set(name, value)
        info.declStarts.set(name, entry.start)
      }
      return value
    } finally {
      resolving.delete(name)
    }
  }

  const evalConstNode = (rawNode: AstNode, depth: number): ConstValue | null => {
    if (depth > MAX_DEPTH) return null
    const node = unwrapAst(rawNode)
    const str = readStaticStringNode(node)
    if (str !== null) return { kind: "string", value: str }

    if (
      node.type === "TemplateLiteral" &&
      Array.isArray(node.quasis) &&
      Array.isArray(node.expressions)
    ) {
      const parts: string[] = []
      for (let i = 0; i < node.quasis.length; i++) {
        const quasi = node.quasis[i] as AstNode | undefined
        const val = quasi?.value as AstNode | undefined
        if (typeof val?.cooked !== "string") return null
        parts.push(val.cooked)
        if (i < node.expressions.length) {
          const expr = node.expressions[i]
          if (!isAstNode(expr)) return null
          const evaluated = evalConstNode(expr, depth + 1)
          if (!evaluated || evaluated.kind !== "string") return null
          parts.push(evaluated.value)
        }
      }
      return { kind: "string", value: parts.join("") }
    }

    if (node.type === "Identifier" && typeof node.name === "string") {
      return resolveLocalConst(node.name, depth + 1)
    }

    if (node.type === "ObjectExpression" && Array.isArray(node.properties)) {
      const entries = new Map<string, ConstValue>()
      for (const rawProp of node.properties) {
        if (!isAstNode(rawProp) || rawProp.type !== "Property") return null
        if (rawProp.kind !== "init" || rawProp.method === true) return null
        const key = readPropertyKey(rawProp)
        if (key === null || !isAstNode(rawProp.value)) return null
        const value = evalConstNode(rawProp.value, depth + 1)
        if (!value) return null
        entries.set(key, value)
      }
      return { kind: "record", entries }
    }

    return null
  }

  for (const name of constInits.keys()) {
    resolveLocalConst(name, 0)
  }

  const parsePureLookup = (fn: AstNode): PureLookupFn | null => {
    if (!isPureFunctionNode(fn) || !Array.isArray(fn.params)) return null
    const params: { name: string; defaultValue?: string }[] = []
    const paramNames = new Set<string>()
    for (const rawParam of fn.params) {
      if (!isAstNode(rawParam)) return null
      if (rawParam.type === "Identifier" && typeof rawParam.name === "string") {
        if (paramNames.has(rawParam.name)) return null
        paramNames.add(rawParam.name)
        params.push({ name: rawParam.name })
      } else if (
        rawParam.type === "AssignmentPattern" &&
        isAstNode(rawParam.left) &&
        rawParam.left.type === "Identifier" &&
        typeof rawParam.left.name === "string" &&
        isAstNode(rawParam.right)
      ) {
        const name = rawParam.left.name
        if (paramNames.has(name)) return null
        const def = evalConstNode(rawParam.right, 0)
        if (!def || def.kind !== "string") return null
        paramNames.add(name)
        params.push({ name, defaultValue: def.value })
      } else {
        return null
      }
    }

    let returnExpr: AstNode | null = null
    if (fn.type === "ArrowFunctionExpression" && fn.expression === true && isAstNode(fn.body)) {
      returnExpr = fn.body
    } else if (
      isAstNode(fn.body) &&
      fn.body.type === "BlockStatement" &&
      Array.isArray(fn.body.body) &&
      fn.body.body.length === 1
    ) {
      const only = fn.body.body[0]
      if (isAstNode(only) && only.type === "ReturnStatement" && isAstNode(only.argument)) {
        returnExpr = only.argument
      }
    }
    if (!returnExpr) return null

    const steps: LookupStep[] = []
    let curr = unwrapAst(returnExpr)
    while (curr.type === "MemberExpression" || curr.type === "ChainExpression") {
      if (curr.type === "ChainExpression") {
        if (!isAstNode(curr.expression)) return null
        curr = unwrapAst(curr.expression)
        continue
      }
      if (curr.computed === true) {
        if (!isAstNode(curr.property)) return null
        const prop = unwrapAst(curr.property)
        if (prop.type === "Identifier" && typeof prop.name === "string" && paramNames.has(prop.name)) {
          steps.push({ kind: "param", name: prop.name })
        } else {
          const key = readStaticStringNode(prop)
          if (key === null) return null
          steps.push({ kind: "key", name: key })
        }
      } else if (isAstNode(curr.property) && curr.property.type === "Identifier" && typeof curr.property.name === "string") {
        steps.push({ kind: "key", name: curr.property.name })
      } else {
        return null
      }
      if (!isAstNode(curr.object)) return null
      curr = unwrapAst(curr.object)
    }

    if (steps.length === 0 || curr.type !== "Identifier" || typeof curr.name !== "string") return null
    const tableName = curr.name
    if (paramNames.has(tableName) || mutated.has(tableName)) return null
    const table = resolveLocalConst(tableName, 0)
    if (!table || table.kind !== "record") return null
    steps.reverse()
    return { kind: "lookup", params, table: table.entries, steps }
  }

  for (const [name, { fn, start }] of fnNodes) {
    if (mutated.has(name)) continue
    const lookup = parsePureLookup(fn)
    if (lookup) {
      info.locals.set(name, lookup)
      info.declStarts.set(name, start)
    }
  }

  return info
}

function getCache(project: Project): Map<string, CacheEntry> {
  let cache = projectCache.get(project)
  if (!cache) {
    cache = new Map()
    projectCache.set(project, cache)
  }
  return cache
}

/** Return cached extracted const/record/pure-lookup metadata for a file in `project` or on disk. */
export function getModuleConstInfo(project: Project, filePath: string): ModuleConstInfo | null {
  const cache = getCache(project)
  const sf = project.getSourceFile(filePath)
  if (sf) {
    const source = sf.getFullText()
    const cached = cache.get(filePath)
    if (cached && cached.source === source) return cached.info
    const info = extractFileConstExports(source, filePath)
    cache.set(filePath, { source, info })
    return info
  }

  if (!existsSync(filePath)) return null
  let mtimeMs: number
  try {
    mtimeMs = statSync(filePath).mtimeMs
  } catch {
    return null
  }
  const cached = cache.get(filePath)
  if (cached && cached.source === undefined && cached.mtimeMs === mtimeMs) return cached.info

  let source: string
  try {
    source = readFileSync(filePath, "utf8")
  } catch {
    return null
  }
  const info = extractFileConstExports(source, filePath)
  cache.set(filePath, { mtimeMs, info })
  return info
}

/** Resolve an exported const string, nested record, or pure-lookup function across re-exports and `export *`. */
export function resolveExportedConst(
  project: Project,
  filePath: string,
  exportName: string,
  seen = new Set<string>(),
): ExportedConst | null {
  const key = `${filePath}\u0000${exportName}`
  if (seen.has(key)) return null
  seen.add(key)

  const info = getModuleConstInfo(project, filePath)
  if (!info) return null

  const exp = info.exports.get(exportName)
  if (exp) {
    if (exp.kind === "local") {
      const local = info.locals.get(exp.localName)
      if (local) return local
      const imp = info.imports.get(exp.localName)
      if (imp) {
        const target = resolveModuleSpecifier(project, imp.specifier, filePath)
        if (target) return resolveExportedConst(project, target, imp.exportName, seen)
      }
      return null
    }
    const target = resolveModuleSpecifier(project, exp.specifier, filePath)
    return target ? resolveExportedConst(project, target, exp.exportName, seen) : null
  }

  if (exportName !== "default") {
    for (const specifier of info.starExports) {
      const target = resolveModuleSpecifier(project, specifier, filePath)
      if (!target) continue
      const resolved = resolveExportedConst(project, target, exportName, seen)
      if (resolved) return resolved
    }
  }

  return null
}

/** Resolve a binding name inside `filePath` (local immutable const/fn, or imported via `resolveModuleSpecifier`). */
export function resolveBindingConst(
  project: Project,
  filePath: string,
  localName: string,
): { value: ExportedConst; isLocal: boolean; declStart?: number } | null {
  const info = getModuleConstInfo(project, filePath)
  if (!info) return null
  if (info.localNames.has(localName)) {
    const local = info.locals.get(localName)
    return local ? { value: local, isLocal: true, declStart: info.declStarts.get(localName) } : null
  }
  const imp = info.imports.get(localName)
  if (!imp) return null
  const target = resolveModuleSpecifier(project, imp.specifier, filePath)
  if (!target) return null
  const value = resolveExportedConst(project, target, imp.exportName)
  return value ? { value, isLocal: false } : null
}

/** Convert a flat 1D string record into a plain object (rejecting `__proto__` keys for safe table emission). */
export function flatStringRecord(value: ExportedConst | undefined): Record<string, string> | null {
  if (!value || value.kind !== "record" || value.entries.size === 0) return null
  const out: Record<string, string> = {}
  for (const [k, v] of value.entries) {
    if (k === "__proto__" || v.kind !== "string") return null
    out[k] = v.value
  }
  return out
}

/** Traverse a static key path inside a const value/record using Map lookups (prototype-safe). */
export function lookupConstPath(root: ExportedConst | undefined, keys: readonly string[]): ConstValue | null {
  if (!root || root.kind === "lookup") return null
  let cur: ConstValue = root
  for (const key of keys) {
    if (cur.kind !== "record") return null
    const next = cur.entries.get(key)
    if (!next) return null
    cur = next
  }
  return cur
}

/** Evaluate a pure-lookup helper call given evaluated string/undefined argument values. */
export function evaluatePureLookup(
  fn: PureLookupFn,
  args: ReadonlyArray<string | undefined>,
): string | null {
  if (args.length > fn.params.length) return null
  const env = new Map<string, string>()
  for (let i = 0; i < fn.params.length; i++) {
    const param = fn.params[i]
    const raw = i < args.length ? args[i] : undefined
    const val = raw !== undefined ? raw : param.defaultValue
    if (val === undefined) return null
    env.set(param.name, val)
  }
  let cur: ConstValue = { kind: "record", entries: fn.table }
  for (const step of fn.steps) {
    if (cur.kind !== "record") return null
    const key = step.kind === "param" ? env.get(step.name) : step.name
    if (key === undefined) return null
    const next = cur.entries.get(key)
    if (!next) return null
    cur = next
  }
  return cur.kind === "string" ? cur.value : null
}
