import path from "node:path"
import {
  Node, SyntaxKind,
  type CallExpression, type ExportDeclaration, type FunctionDeclaration, type SourceFile, type VariableDeclaration,
} from "ts-morph"
import { parseSync, visitorKeys } from "oxc-parser"
import MagicString from "magic-string"
import { isMergePackage, MERGE_EXPORT_NAMES, MERGE_FACTORY_NAMES } from "../analyzer/packages"
import type { CnFn } from "../config/loadCn"
import { computeTokensHash, readCachedGroups, writeCachedGroups } from "../config/cache"
import { directiveInsertOffset } from "../transform/elide"

const MagicStringCtor = (
  typeof MagicString === "function"
    ? MagicString
    : (MagicString as unknown as { default: typeof MagicString }).default
) as typeof MagicString

/**
 * Build-time replacement for the cn module's runtime dependency on tailwind-merge + clsx.
 *
 * Probes the real `cn` to learn equivalence classes and asymmetric direct claims
 * (e.g. `p` claims `px`, `px` claims nothing) and emits a dependency-free
 * right-to-left resolver validated against observed `cn()` results.
 */

export type ParsedToken = { modifiers: string[]; important: boolean; base: string }

/**
 * Parse a class token into modifiers, important flag, and base (including any
 * `/opacity` postfix). Splits on top-level `:` only (bracket/paren aware).
 */
export function parseToken(token: string): ParsedToken {
  const modifiers: string[] = []
  let bd = 0, pd = 0, start = 0
  for (let i = 0; i < token.length; i++) {
    const ch = token[i]
    if (bd === 0 && pd === 0 && ch === ":") { modifiers.push(token.slice(start, i)); start = i + 1; continue }
    if (ch === "[") bd++; else if (ch === "]") bd--
    else if (ch === "(") pd++; else if (ch === ")") pd--
  }
  let base = modifiers.length === 0 ? token : token.slice(start)
  let important = false
  if (base.endsWith("!")) { base = base.slice(0, -1); important = true }
  else if (base.startsWith("!")) { base = base.slice(1); important = true }
  return { modifiers, important, base }
}

/** Parse a `"dropped < winner"` group string into its two class tokens. */
export function parsePair(group: string): [string, string] | null {
  const idx = group.lastIndexOf("<")
  if (idx < 0) return null
  const dropped = group.slice(0, idx).trim()
  const winner = group.slice(idx + 1).trim()
  return dropped && winner ? [dropped, winner] : null
}

/** Union observed conflict pairs into transitive families over modifier-stripped bases. */
export function buildFamilies(groups: Iterable<string>): string[][] {
  const parent = new Map<string, string>()
  const find = (a: string): string => {
    while (parent.get(a) !== a) { parent.set(a, parent.get(parent.get(a)!)!); a = parent.get(a)! }
    return a
  }
  for (const group of groups) {
    const pair = parsePair(group)
    if (!pair) continue
    const a = parseToken(pair[0]).base, b = parseToken(pair[1]).base
    if (a === b) continue
    if (!parent.has(a)) parent.set(a, a)
    if (!parent.has(b)) parent.set(b, b)
    const ra = find(a), rb = find(b)
    if (ra !== rb) parent.set(ra, rb)
  }
  const byRoot = new Map<string, string[]>()
  for (const m of parent.keys()) {
    const root = find(m)
    const list = byRoot.get(root)
    if (list) list.push(m); else byRoot.set(root, [m])
  }
  return [...byRoot.values()].map((m) => m.sort()).sort((a, b) => (a[0] < b[0] ? -1 : 1))
}

/** Default tailwind-merge v3 order-sensitive modifiers (arbitrary `[...]` variants also break sorting). */
export const ORDER_SENSITIVE_MODIFIERS = [
  "*", "**", "after", "backdrop", "before", "details-content",
  "file", "first-letter", "first-line", "marker", "placeholder", "selection",
]
const ORDER_SENSITIVE_SET = new Set(ORDER_SENSITIVE_MODIFIERS)

export type LearnedGroups = {
  /** Equivalence classes of base tokens (tokens that mutually override each other). */
  groups: string[][]
  /** Asymmetric cross-group claims: groupIndex -> claimed group indices (excluding self). */
  crossClaims: Record<number, number[]>
}
export type FrontierFile = { filePath: string; source: string; hasKeptCn?: boolean; cnModulePath?: string }
export type CharRange = { start: number; end: number }
export type ScopedFrontierFile = {
  filePath: string
  source: string
  /** Kept `cn()` call expression character ranges `[start, end)` in this file. */
  keptCallRanges?: readonly CharRange[]
  /** 1-based line numbers of JSX opening/self-closing elements passing props to kept-cn components. */
  propUseSiteLines?: readonly number[]
}
export type ScopedFrontierOptions = {
  files: Iterable<ScopedFrontierFile>
  /** Resolve an import or re-export specifier relative to `fromFile` to a file path matching `files`. */
  resolveImport?: (fromFile: string, specifier: string) => string | null
  /** Component names (poisoned / no-use-sites) whose JSX `className`/`class` attributes are scanned across files. */
  fallbackComponentNames?: ReadonlySet<string>
  /** Unattributed kept-cn helper function names whose call arguments are scanned across files. */
  fallbackHelperNames?: ReadonlySet<string>
  /** Target component exports (`filePath -> exportNames`) for tracking aliased/default/namespace imports. */
  fallbackComponentTargets?: ReadonlyMap<string, ReadonlySet<string>>
  /** Target helper exports (`filePath -> exportNames`) for tracking aliased/default/namespace imports. */
  fallbackHelperTargets?: ReadonlyMap<string, ReadonlySet<string>>
  /** Optional cn module path (skipped when following helper imports). */
  cnModulePath?: string
}
export type BuildResolverOptions = { pruneSingletons?: boolean; cacheDir?: string; cnHash?: string }
export type ResolverValidation = { total: number; passed: number; failed: number; failures: { raw: string; expected: string; got: string }[] }

const CLASS_CALLEE_NAMES = new Set(["cn", "twMerge", "clsx", "cx", "cva"])
const CLASS_HELPER_PACKAGES = new Set([
  "tailwind-merge", "clsx", "class-variance-authority", "cn", "cn/config", "cn/engine", "cn/lite",
])
const CLASS_HELPER_EXPORT_RE = /(?:class(?:es|name)?|variants?|styles?)$/i
const LOCAL_CN_IMPORT_RE = /(?:^|\/)(?:utils|cn)(?:\.[cm]?[jt]sx?)?$/i
const SKIP_VISITOR_KEYS = new Set(["typeAnnotation", "typeArguments", "typeParameters", "returnType"])
const UNWRAP_NODE_TYPES = new Set([
  "TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion",
  "TSNonNullExpression", "ParenthesizedExpression", "ChainExpression",
])
const CLASS_INIT_TYPES = new Set([
  "TemplateLiteral", "ArrayExpression", "ObjectExpression", "ConditionalExpression", "LogicalExpression",
])
const FUNC_NODE_TYPES = new Set(["FunctionExpression", "ArrowFunctionExpression", "FunctionDeclaration"])

type AstNode = { type: string; [key: string]: unknown }
const isAstNode = (v: unknown): v is AstNode =>
  typeof v === "object" && v !== null && typeof (v as AstNode).type === "string"
const isId = (v: unknown): v is AstNode & { name: string } =>
  isAstNode(v) && v.type === "Identifier" && typeof v.name === "string"
const isStr = (v: unknown): v is AstNode & { value: string } =>
  isAstNode(v) && v.type === "Literal" && typeof v.value === "string"
const isClassExportId = (v: unknown): boolean => isId(v) && CLASS_HELPER_EXPORT_RE.test(v.name)

function isValidBaseToken(base: string): boolean {
  let bd = 0
  for (let i = 0; i < base.length; i++) {
    const ch = base[i]
    if (ch === "[") bd++
    else if (ch === "]") { if (--bd < 0) return false }
    else if (bd === 0 && !/[a-z0-9_!@#/().,%:+=-]/i.test(ch)) return false
  }
  return bd === 0
}

function addTokensFromText(raw: string, bases: Set<string>): void {
  if (!raw) return
  for (const tok of raw.split(/\s+/)) {
    if (!tok || tok.length > 100 || !/^[a-zA-Z0-9_!@[*:-]/.test(tok)) continue
    const base = parseToken(tok).base
    if (base && isValidBaseToken(base)) bases.add(base)
  }
}

function getCalleeName(callee: unknown): string | null {
  if (isId(callee)) return callee.name
  if (isAstNode(callee) && callee.type === "MemberExpression" && !callee.computed && isId(callee.property)) {
    return callee.property.name
  }
  return null
}

function isCustomComponentTag(name: unknown): boolean {
  if (!isAstNode(name)) return false
  if (name.type === "JSXMemberExpression") return true
  return name.type === "JSXIdentifier" && typeof name.name === "string" && /^[A-Z]/.test(name.name)
}

function isClassConstInit(init: AstNode): boolean {
  let cur = init
  while (UNWRAP_NODE_TYPES.has(cur.type) && isAstNode(cur.expression)) cur = cur.expression
  if (CLASS_INIT_TYPES.has(cur.type)) return true
  if (cur.type === "Literal") return typeof cur.value === "string"
  if (cur.type === "BinaryExpression") return cur.operator === "+"
  if (cur.type === "CallExpression") {
    const name = getCalleeName(cur.callee)
    return name !== null && CLASS_CALLEE_NAMES.has(name)
  }
  return false
}

function forEachChildNode(node: AstNode, fn: (child: AstNode) => void): void {
  const keys = visitorKeys[node.type]
  if (!keys) return
  for (const key of keys) {
    if (SKIP_VISITOR_KEYS.has(key)) continue
    const val = node[key]
    if (Array.isArray(val)) {
      for (const item of val) if (isAstNode(item)) fn(item)
    } else if (isAstNode(val)) {
      fn(val)
    }
  }
}

function collectStringsInNode(node: AstNode, bases: Set<string>): void {
  if (node.type === "Literal") {
    if (typeof node.value === "string") addTokensFromText(node.value, bases)
    return
  }
  if (node.type === "TemplateLiteral" && Array.isArray(node.quasis)) {
    for (const q of node.quasis) {
      if (isAstNode(q) && q.type === "TemplateElement") {
        const value = q.value as { cooked?: string | null; raw?: string } | undefined
        addTokensFromText(value?.cooked ?? value?.raw ?? "", bases)
      }
    }
    if (Array.isArray(node.expressions)) {
      for (const expr of node.expressions) if (isAstNode(expr)) collectStringsInNode(expr, bases)
    }
    return
  }
  if (node.type === "Property") {
    // Only extract string/template literal keys (never bare Identifier keys)
    if (isAstNode(node.key) && (node.key.type === "Literal" || node.key.type === "TemplateLiteral")) {
      collectStringsInNode(node.key, bases)
    }
    if (isAstNode(node.value)) collectStringsInNode(node.value, bases)
    return
  }
  if (FUNC_NODE_TYPES.has(node.type)) return
  forEachChildNode(node, (child) => collectStringsInNode(child, bases))
}

const stripModuleExt = (p: string): string => p.replace(/\.(?:[cm]?[jt]sx?)$/, "")

function importReferencesCnModule(node: AstNode, filePath: string, cnModulePath?: string): boolean {
  if (!isStr(node.source)) return false
  const spec = node.source.value
  if (CLASS_HELPER_PACKAGES.has(spec) || LOCAL_CN_IMPORT_RE.test(spec)) return true
  if (!cnModulePath) return false
  const targetNoExt = stripModuleExt(path.resolve(cnModulePath))
  if (spec.startsWith(".")) {
    return stripModuleExt(path.resolve(path.dirname(filePath), spec)) === targetNoExt
  }
  return spec === cnModulePath || stripModuleExt(spec) === stripModuleExt(cnModulePath)
}

function isFileClassRelevant(program: AstNode, filePath: string, cnModulePath?: string): boolean {
  let relevant = false
  const walk = (node: AstNode): void => {
    if (relevant) return
    if (
      (node.type === "ImportDeclaration" && importReferencesCnModule(node, filePath, cnModulePath)) ||
      (node.type === "CallExpression" && CLASS_CALLEE_NAMES.has(getCalleeName(node.callee) ?? ""))
    ) { relevant = true; return }
    if (node.type === "ExportNamedDeclaration") {
      const decl = node.declaration
      const hitsDecl = isAstNode(decl) && (
        (decl.type === "VariableDeclaration" && Array.isArray(decl.declarations) && decl.declarations.some((d) => isAstNode(d) && isClassExportId(d.id))) ||
        (decl.type === "FunctionDeclaration" && isClassExportId(decl.id))
      )
      const hitsSpec = Array.isArray(node.specifiers) && node.specifiers.some((sp) => isAstNode(sp) && isClassExportId(sp.exported))
      if (hitsDecl || hitsSpec) { relevant = true; return }
    }
    forEachChildNode(node, walk)
  }
  walk(program)
  return relevant
}

/**
 * Conservative AST-based token extractor (`oxc-parser`) collecting base tokens from:
 * - `cn` / `twMerge` / `clsx` / `cx` / `cva` call arguments;
 * - `className` / `class` JSX attributes on custom components;
 * - class-shaped `const` initializers and return expressions in class-relevant files.
 */
export function scanFrontierTokens(files: Iterable<FrontierFile>): string[] {
  const bases = new Set<string>()
  for (const file of files) {
    let program: AstNode
    try {
      const parsed = parseSync(file.filePath, file.source, { sourceType: "module" })
      if (!isAstNode(parsed.program)) continue
      program = parsed.program as unknown as AstNode
    } catch { continue }

    const relevant = file.hasKeptCn === true || isFileClassRelevant(program, file.filePath, file.cnModulePath)
    const walk = (node: AstNode): void => {
      if (node.type === "CallExpression" && Array.isArray(node.arguments) && CLASS_CALLEE_NAMES.has(getCalleeName(node.callee) ?? "")) {
        for (const arg of node.arguments) if (isAstNode(arg)) collectStringsInNode(arg, bases)
      } else if (node.type === "JSXOpeningElement" && isCustomComponentTag(node.name) && Array.isArray(node.attributes)) {
        for (const attr of node.attributes) {
          if (
            isAstNode(attr) && attr.type === "JSXAttribute" &&
            isAstNode(attr.name) && attr.name.type === "JSXIdentifier" &&
            (attr.name.name === "className" || attr.name.name === "class") && isAstNode(attr.value)
          ) collectStringsInNode(attr.value, bases)
        }
      } else if (relevant && node.type === "VariableDeclaration" && Array.isArray(node.declarations)) {
        for (const decl of node.declarations) {
          if (isAstNode(decl) && decl.type === "VariableDeclarator" && isAstNode(decl.init) && isClassConstInit(decl.init)) {
            collectStringsInNode(decl.init, bases)
          }
        }
      } else if (relevant && node.type === "ReturnStatement" && isAstNode(node.argument) && isClassConstInit(node.argument)) {
        collectStringsInNode(node.argument, bases)
      }
      forEachChildNode(node, walk)
    }
    walk(program)
  }
  return [...bases].sort()
}

type LocalDecl = { node: AstNode; init: AstNode | null; scopeStart: number; scopeEnd: number }
type ImportEntry = { source: string; imported: string }
type ParsedScopedFile = {
  filePath: string
  source: string
  program: AstNode
  localDecls: Map<string, LocalDecl[]>
  imports: Map<string, ImportEntry>
  localExports: Map<string, string>
  defaultExportExpr: AstNode | null
  reexports: Map<string, ImportEntry>
  exportAllSources: string[]
  lineStarts: number[] | null
}

const SCOPE_NODE_TYPES = new Set([
  "Program", "BlockStatement", "FunctionDeclaration", "FunctionExpression",
  "ArrowFunctionExpression", "ForStatement", "ForInStatement", "ForOfStatement",
  "CatchClause", "SwitchStatement",
])
const ASSIGN_CLASS_OPS = new Set(["=", "+=", "||=", "??=", "&&="])
const getExportName = (n: unknown): string | null =>
  isId(n) ? n.name : isStr(n) ? n.value : null
const nodeSpan = (n: AstNode): [number, number] => [
  typeof n.start === "number" ? n.start : 0,
  typeof n.end === "number" ? n.end : 0,
]

function computeLineStarts(source: string): number[] {
  const starts = [0]
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) starts.push(i + 1)
  return starts
}

function lineOfOffset(lineStarts: number[], offset: number): number {
  let lo = 0, hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

function unwrapAst(node: AstNode): AstNode {
  let cur = node
  while (UNWRAP_NODE_TYPES.has(cur.type) && isAstNode(cur.expression)) cur = cur.expression
  return cur
}

function collectPatternBindings(
  pattern: AstNode,
  init: AstNode | null,
  scopeStart: number,
  scopeEnd: number,
  add: (name: string, decl: LocalDecl) => void,
): void {
  if (pattern.type === "Identifier" && typeof pattern.name === "string") {
    add(pattern.name, { node: pattern, init, scopeStart, scopeEnd })
  } else if (pattern.type === "AssignmentPattern" && isAstNode(pattern.left)) {
    const right = isAstNode(pattern.right) ? pattern.right : null
    if (right) collectPatternBindings(pattern.left, right, scopeStart, scopeEnd, add)
    if (init) collectPatternBindings(pattern.left, init, scopeStart, scopeEnd, add)
  } else if (pattern.type === "ObjectPattern" && Array.isArray(pattern.properties)) {
    for (const prop of pattern.properties) {
      if (!isAstNode(prop)) continue
      if (prop.type === "Property" && isAstNode(prop.value)) {
        collectPatternBindings(prop.value, init, scopeStart, scopeEnd, add)
      } else if (prop.type === "RestElement" && isAstNode(prop.argument)) {
        collectPatternBindings(prop.argument, init, scopeStart, scopeEnd, add)
      }
    }
  } else if (pattern.type === "ArrayPattern" && Array.isArray(pattern.elements)) {
    for (const el of pattern.elements) {
      if (isAstNode(el)) collectPatternBindings(el, init, scopeStart, scopeEnd, add)
    }
  } else if (pattern.type === "RestElement" && isAstNode(pattern.argument)) {
    collectPatternBindings(pattern.argument, init, scopeStart, scopeEnd, add)
  }
}

function parseScopedFile(file: ScopedFrontierFile): ParsedScopedFile | null {
  let program: AstNode
  try {
    const parsed = parseSync(file.filePath, file.source, { sourceType: "module" })
    if (!isAstNode(parsed.program)) return null
    program = parsed.program as unknown as AstNode
  } catch {
    return null
  }

  const localDecls = new Map<string, LocalDecl[]>()
  const imports = new Map<string, ImportEntry>()
  const localExports = new Map<string, string>()
  const reexports = new Map<string, ImportEntry>()
  const exportAllSources: string[] = []
  let defaultExportExpr: AstNode | null = null

  const addDecl = (name: string, decl: LocalDecl): void => {
    let list = localDecls.get(name)
    if (!list) { list = []; localDecls.set(name, list) }
    list.push(decl)
  }

  const indexDecls = (node: AstNode, scopeStart: number, scopeEnd: number, fnScopeStart: number, fnScopeEnd: number): void => {
    let nextS = scopeStart, nextE = scopeEnd, nextFS = fnScopeStart, nextFE = fnScopeEnd
    if (SCOPE_NODE_TYPES.has(node.type)) {
      ;[nextS, nextE] = nodeSpan(node)
      if (FUNC_NODE_TYPES.has(node.type)) {
        nextFS = nextS; nextFE = nextE
        if (node.type === "FunctionDeclaration" && isId(node.id)) {
          addDecl(node.id.name, { node, init: node, scopeStart, scopeEnd })
        }
        if (Array.isArray(node.params)) {
          for (const param of node.params) {
            if (isAstNode(param)) collectPatternBindings(param, null, nextS, nextE, addDecl)
          }
        }
      }
    } else if (node.type === "VariableDeclaration" && Array.isArray(node.declarations)) {
      const isVar = node.kind === "var"
      const ds = isVar ? fnScopeStart : scopeStart
      const de = isVar ? fnScopeEnd : scopeEnd
      for (const decl of node.declarations) {
        if (isAstNode(decl) && decl.type === "VariableDeclarator" && isAstNode(decl.id)) {
          const init = isAstNode(decl.init) ? decl.init : null
          collectPatternBindings(decl.id, init, ds, de, addDecl)
        }
      }
    }
    forEachChildNode(node, (child) => indexDecls(child, nextS, nextE, nextFS, nextFE))
  }

  const [progStart, progEnd] = nodeSpan(program)
  indexDecls(program, progStart, progEnd, progStart, progEnd)

  if (Array.isArray(program.body)) {
    for (const stmt of program.body) {
      if (!isAstNode(stmt)) continue
      if (stmt.type === "ImportDeclaration" && stmt.importKind !== "type" && isStr(stmt.source) && Array.isArray(stmt.specifiers)) {
        const source = stmt.source.value
        for (const sp of stmt.specifiers) {
          if (!isAstNode(sp) || !isId(sp.local)) continue
          if (sp.type === "ImportSpecifier" && sp.importKind !== "type") {
            const imported = getExportName(sp.imported)
            if (imported) imports.set(sp.local.name, { source, imported })
          } else if (sp.type === "ImportDefaultSpecifier") {
            imports.set(sp.local.name, { source, imported: "default" })
          } else if (sp.type === "ImportNamespaceSpecifier") {
            imports.set(sp.local.name, { source, imported: "*" })
          }
        }
      } else if (stmt.type === "ExportNamedDeclaration" && stmt.exportKind !== "type") {
        const source = isStr(stmt.source) ? stmt.source.value : null
        if (source && Array.isArray(stmt.specifiers)) {
          for (const sp of stmt.specifiers) {
            if (!isAstNode(sp) || sp.exportKind === "type") continue
            const local = getExportName(sp.local)
            const exported = getExportName(sp.exported)
            if (local && exported) reexports.set(exported, { source, imported: local })
          }
        } else {
          if (Array.isArray(stmt.specifiers)) {
            for (const sp of stmt.specifiers) {
              if (!isAstNode(sp) || sp.exportKind === "type") continue
              const local = getExportName(sp.local)
              const exported = getExportName(sp.exported)
              if (local && exported) localExports.set(exported, local)
            }
          }
          const decl = stmt.declaration
          if (isAstNode(decl)) {
            if (decl.type === "FunctionDeclaration" && isId(decl.id)) {
              localExports.set(decl.id.name, decl.id.name)
            } else if (decl.type === "VariableDeclaration" && Array.isArray(decl.declarations)) {
              for (const d of decl.declarations) {
                if (isAstNode(d) && d.type === "VariableDeclarator" && isAstNode(d.id)) {
                  collectPatternBindings(d.id, null, progStart, progEnd, (name) => {
                    localExports.set(name, name)
                  })
                }
              }
            }
          }
        }
      } else if (stmt.type === "ExportAllDeclaration" && stmt.exportKind !== "type" && isStr(stmt.source)) {
        const exported = getExportName(stmt.exported)
        if (exported) reexports.set(exported, { source: stmt.source.value, imported: "*" })
        else exportAllSources.push(stmt.source.value)
      } else if (stmt.type === "ExportDefaultDeclaration" && isAstNode(stmt.declaration)) {
        const decl = unwrapAst(stmt.declaration)
        if (isId(decl)) localExports.set("default", decl.name)
        else defaultExportExpr = decl
      }
    }
  }

  return {
    filePath: file.filePath,
    source: file.source,
    program,
    localDecls,
    imports,
    localExports,
    defaultExportExpr,
    reexports,
    exportAllSources,
    lineStarts: null,
  }
}

type RefUse = { name: string; pos: number }

function collectStringsAndRefs(node: AstNode, bases: Set<string>, refs: RefUse[]): void {
  if (node.type === "Literal") {
    if (typeof node.value === "string") addTokensFromText(node.value, bases)
    return
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    refs.push({ name: node.name, pos: typeof node.start === "number" ? node.start : 0 })
    return
  }
  if (node.type === "TemplateLiteral" && Array.isArray(node.quasis)) {
    for (const q of node.quasis) {
      if (isAstNode(q) && q.type === "TemplateElement") {
        const value = q.value as { cooked?: string | null; raw?: string } | undefined
        addTokensFromText(value?.cooked ?? value?.raw ?? "", bases)
      }
    }
    if (Array.isArray(node.expressions)) {
      for (const expr of node.expressions) if (isAstNode(expr)) collectStringsAndRefs(expr, bases, refs)
    }
    return
  }
  if (node.type === "Property") {
    if (isAstNode(node.key)) {
      if (node.key.type === "Literal" || node.key.type === "TemplateLiteral") {
        collectStringsAndRefs(node.key, bases, refs)
      } else if (node.computed === true) {
        collectStringsAndRefs(node.key, bases, refs)
      }
    }
    if (isAstNode(node.value)) collectStringsAndRefs(node.value, bases, refs)
    return
  }
  if (node.type === "MemberExpression") {
    if (isAstNode(node.object)) collectStringsAndRefs(node.object, bases, refs)
    if (node.computed === true && isAstNode(node.property)) collectStringsAndRefs(node.property, bases, refs)
    return
  }
  forEachChildNode(node, (child) => collectStringsAndRefs(child, bases, refs))
}

function collectFunctionBodyTokensAndRefs(fnNode: AstNode, bases: Set<string>, refs: RefUse[]): void {
  if (!isAstNode(fnNode.body)) return
  if (fnNode.expression === true) {
    collectStringsAndRefs(fnNode.body, bases, refs)
    return
  }
  const walk = (node: AstNode): void => {
    if (FUNC_NODE_TYPES.has(node.type)) return
    if (node.type === "ReturnStatement" && isAstNode(node.argument)) {
      collectStringsAndRefs(node.argument, bases, refs)
      return
    }
    if (node.type === "AssignmentExpression" && typeof node.operator === "string" && ASSIGN_CLASS_OPS.has(node.operator) && isAstNode(node.right)) {
      collectStringsAndRefs(node.right, bases, refs)
      return
    }
    if (node.type === "CallExpression" && Array.isArray(node.arguments) && CLASS_CALLEE_NAMES.has(getCalleeName(node.callee) ?? "")) {
      for (const arg of node.arguments) if (isAstNode(arg)) collectStringsAndRefs(arg, bases, refs)
      return
    }
    forEachChildNode(node, walk)
  }
  walk(fnNode.body)
}

function collectJsxPropTokensAndRefs(opening: AstNode, bases: Set<string>, refs: RefUse[]): void {
  if (!Array.isArray(opening.attributes)) return
  for (const attr of opening.attributes) {
    if (!isAstNode(attr)) continue
    if (
      attr.type === "JSXAttribute" &&
      isAstNode(attr.name) && attr.name.type === "JSXIdentifier" &&
      (attr.name.name === "className" || attr.name.name === "class") &&
      isAstNode(attr.value)
    ) {
      collectStringsAndRefs(attr.value, bases, refs)
    } else if (attr.type === "JSXSpreadAttribute" && isAstNode(attr.argument)) {
      const arg = unwrapAst(attr.argument)
      if (arg.type === "ObjectExpression" && Array.isArray(arg.properties)) {
        for (const prop of arg.properties) {
          if (!isAstNode(prop) || prop.type !== "Property" || !isAstNode(prop.value)) continue
          const keyName = getExportName(prop.key)
          if (keyName === "className" || keyName === "class") collectStringsAndRefs(prop.value, bases, refs)
        }
      }
    }
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function buildFallbackRegex(names?: ReadonlySet<string>, targets?: ReadonlyMap<string, ReadonlySet<string>>): { re: RegExp | null; hasBarrel: boolean } {
  const tokens = new Set<string>()
  let hasBarrel = false
  if (names) for (const n of names) if (n) tokens.add(escapeRegExp(n))
  if (targets) {
    for (const filePath of targets.keys()) {
      const base = path.basename(filePath).replace(/\.(?:[cm]?[jt]sx?)$/, "")
      if (base === "index") hasBarrel = true
      else if (base) tokens.add(escapeRegExp(base))
    }
  }
  return { re: tokens.size > 0 ? new RegExp(`\\b(?:${[...tokens].join("|")})\\b`) : null, hasBarrel }
}

/**
 * Call-site-scoped AST token extractor (`oxc-parser`).
 *
 * Scans only:
 * - arguments of kept `cn()` calls (`keptCallRanges`);
 * - `className`/`class` attributes at kept-cn component use sites (`propUseSiteLines`)
 *   and across files for poisoned / no-use-sites components (`fallbackComponentNames` /
 *   `fallbackComponentTargets`), plus arguments of unattributed kept helpers;
 * - local declarations and imported helper modules (by exported binding name)
 *   transitively referenced by any of the above.
 */
export function scanScopedFrontierTokens(options: ScopedFrontierOptions): string[] {
  const bases = new Set<string>()
  const filesByPath = new Map<string, ScopedFrontierFile>()
  for (const f of options.files) {
    filesByPath.set(f.filePath, f)
    const norm = path.resolve(f.filePath)
    if (norm !== f.filePath) filesByPath.set(norm, f)
  }

  const cnModuleNorm = options.cnModulePath ? path.resolve(options.cnModulePath) : null
  const resolveCache = new Map<string, string | null>()
  const resolveCached = (fromFile: string, spec: string): string | null => {
    if (!options.resolveImport) return null
    const key = `${fromFile}\0${spec}`
    if (resolveCache.has(key)) return resolveCache.get(key)!
    const raw = options.resolveImport(fromFile, spec)
    let resolved: string | null = null
    if (raw) {
      const norm = path.resolve(raw)
      if (norm !== cnModuleNorm) {
        if (filesByPath.has(raw)) resolved = raw
        else if (filesByPath.has(norm)) resolved = norm
      }
    }
    resolveCache.set(key, resolved)
    return resolved
  }

  const parsedCache = new Map<string, ParsedScopedFile | null>()
  const getParsed = (filePath: string): ParsedScopedFile | null => {
    if (parsedCache.has(filePath)) return parsedCache.get(filePath)!
    const file = filesByPath.get(filePath)
    const parsed = file ? parseScopedFile(file) : null
    parsedCache.set(filePath, parsed)
    return parsed
  }

  const fallbackCompNames = options.fallbackComponentNames
  const fallbackHelperNames = options.fallbackHelperNames
  const fallbackCompTargets = options.fallbackComponentTargets
  const fallbackHelperTargets = options.fallbackHelperTargets
  const hasCompFallback = Boolean((fallbackCompNames && fallbackCompNames.size > 0) || (fallbackCompTargets && fallbackCompTargets.size > 0))
  const hasHelperFallback = Boolean((fallbackHelperNames && fallbackHelperNames.size > 0) || (fallbackHelperTargets && fallbackHelperTargets.size > 0))
  const compPrefilter = hasCompFallback ? buildFallbackRegex(fallbackCompNames, fallbackCompTargets) : { re: null, hasBarrel: false }
  const helperPrefilter = hasHelperFallback ? buildFallbackRegex(fallbackHelperNames, fallbackHelperTargets) : { re: null, hasBarrel: false }

  const matchesTargetImport = (
    file: ParsedScopedFile,
    localName: string,
    memberName: string | null,
    targets?: ReadonlyMap<string, ReadonlySet<string>>,
  ): boolean => {
    if (!targets || targets.size === 0) return false
    const imp = file.imports.get(localName)
    if (!imp) return false
    const resolved = resolveCached(file.filePath, imp.source)
    if (!resolved) return false
    const exportedSet = targets.get(resolved) ?? targets.get(path.resolve(resolved))
    if (!exportedSet) return false
    if (imp.imported === "*") return memberName !== null && exportedSet.has(memberName)
    return exportedSet.has(imp.imported)
  }

  const matchesFallbackComponent = (file: ParsedScopedFile, nameNode: AstNode): boolean => {
    if (nameNode.type === "JSXIdentifier" && typeof nameNode.name === "string") {
      if (fallbackCompNames?.has(nameNode.name)) return true
      return matchesTargetImport(file, nameNode.name, null, fallbackCompTargets)
    }
    if (nameNode.type === "JSXMemberExpression" && isAstNode(nameNode.property) && isId(nameNode.property)) {
      if (fallbackCompNames?.has(nameNode.property.name)) return true
      let root: AstNode | undefined = isAstNode(nameNode.object) ? nameNode.object : undefined
      while (root && root.type === "JSXMemberExpression") root = isAstNode(root.object) ? root.object : undefined
      if (isId(root)) return matchesTargetImport(file, root.name, nameNode.property.name, fallbackCompTargets)
    }
    return false
  }

  const matchesFallbackHelper = (file: ParsedScopedFile, callee: unknown): boolean => {
    if (isId(callee)) {
      if (fallbackHelperNames?.has(callee.name)) return true
      return matchesTargetImport(file, callee.name, null, fallbackHelperTargets)
    }
    if (isAstNode(callee) && callee.type === "MemberExpression" && !callee.computed && isId(callee.property)) {
      if (fallbackHelperNames?.has(callee.property.name)) return true
      if (isId(callee.object)) return matchesTargetImport(file, callee.object.name, callee.property.name, fallbackHelperTargets)
    }
    return false
  }

  type QueueTask =
    | { kind: "decl"; filePath: string; decl: LocalDecl }
    | { kind: "export"; filePath: string; name: string }
    | { kind: "all"; filePath: string }

  const queue: QueueTask[] = []
  const visitedDecls = new Set<string>()
  const visitedExports = new Set<string>()
  const visitedAll = new Set<string>()

  const enqueueDecl = (filePath: string, decl: LocalDecl): void => {
    const key = `${filePath}\0${decl.node.start ?? -1}\0${decl.init?.start ?? -1}`
    if (visitedDecls.has(key)) return
    visitedDecls.add(key)
    queue.push({ kind: "decl", filePath, decl })
  }

  const enqueueExport = (filePath: string, name: string): void => {
    const key = `${filePath}\0${name}`
    if (visitedExports.has(key)) return
    visitedExports.add(key)
    queue.push({ kind: "export", filePath, name })
  }

  const enqueueAll = (filePath: string): void => {
    if (visitedAll.has(filePath)) return
    visitedAll.add(filePath)
    queue.push({ kind: "all", filePath })
  }

  const followRefs = (file: ParsedScopedFile, refs: RefUse[]): void => {
    for (const ref of refs) {
      const candidates = file.localDecls.get(ref.name)
      if (candidates && candidates.length > 0) {
        let bestSpan = Infinity
        const matched: LocalDecl[] = []
        for (const d of candidates) {
          if (ref.pos >= d.scopeStart && ref.pos <= d.scopeEnd) {
            const span = d.scopeEnd - d.scopeStart
            if (span < bestSpan) { bestSpan = span; matched.length = 0; matched.push(d) }
            else if (span === bestSpan) matched.push(d)
          }
        }
        if (matched.length > 0) {
          for (const d of matched) enqueueDecl(file.filePath, d)
          continue
        }
      }
      const imp = file.imports.get(ref.name)
      if (imp) {
        const resolved = resolveCached(file.filePath, imp.source)
        if (resolved) enqueueExport(resolved, imp.imported)
      }
    }
  }

  // Pass 1: seed from kept calls, known prop use sites, and fallback component/helper sites.
  const seenFiles = new Set<ScopedFrontierFile>()
  for (const file of filesByPath.values()) {
    if (seenFiles.has(file)) continue
    seenFiles.add(file)
    const hasKept = Boolean(file.keptCallRanges && file.keptCallRanges.length > 0)
    const hasPropLines = Boolean(file.propUseSiteLines && file.propUseSiteLines.length > 0)
    const mayHaveFallbackComp =
      hasCompFallback &&
      /\bclass(?:Name)?\s*=|\{\s*\.\.\.\s*\{/.test(file.source) &&
      (compPrefilter.hasBarrel || compPrefilter.re === null || compPrefilter.re.test(file.source))
    const mayHaveFallbackHelper =
      hasHelperFallback &&
      (helperPrefilter.hasBarrel || helperPrefilter.re === null || helperPrefilter.re.test(file.source))
    if (!hasKept && !hasPropLines && !mayHaveFallbackComp && !mayHaveFallbackHelper) continue

    const parsed = getParsed(file.filePath)
    if (!parsed) continue

    const keptByStart = new Map<number, number>()
    if (hasKept) for (const r of file.keptCallRanges!) keptByStart.set(r.start, r.end)
    const propLineSet = hasPropLines ? new Set(file.propUseSiteLines!) : null
    if (propLineSet && !parsed.lineStarts) parsed.lineStarts = computeLineStarts(parsed.source)

    const refs: RefUse[] = []
    const walk = (node: AstNode): void => {
      if (node.type === "CallExpression" && Array.isArray(node.arguments)) {
        const isKept = hasKept && typeof node.start === "number" && keptByStart.has(node.start)
        const isFallbackHelper = mayHaveFallbackHelper && matchesFallbackHelper(parsed, node.callee)
        if (isKept || isFallbackHelper) {
          for (const arg of node.arguments) if (isAstNode(arg)) collectStringsAndRefs(arg, bases, refs)
        }
      } else if (node.type === "JSXOpeningElement" && isCustomComponentTag(node.name)) {
        const onPropLine =
          propLineSet !== null &&
          parsed.lineStarts !== null &&
          typeof node.start === "number" &&
          propLineSet.has(lineOfOffset(parsed.lineStarts, node.start))
        const isFallbackComp = mayHaveFallbackComp && isAstNode(node.name) && matchesFallbackComponent(parsed, node.name)
        if (onPropLine || isFallbackComp) collectJsxPropTokensAndRefs(node, bases, refs)
      }
      forEachChildNode(node, walk)
    }
    walk(parsed.program)
    if (refs.length > 0) followRefs(parsed, refs)
  }

  // Pass 2: drain transitive local declarations and imported helper bindings.
  for (let i = 0; i < queue.length; i++) {
    const task = queue[i]
    const parsed = getParsed(task.filePath)
    if (!parsed) continue

    if (task.kind === "decl") {
      const { init } = task.decl
      if (!init) continue
      const refs: RefUse[] = []
      const unwrapped = unwrapAst(init)
      if (FUNC_NODE_TYPES.has(unwrapped.type)) collectFunctionBodyTokensAndRefs(unwrapped, bases, refs)
      else collectStringsAndRefs(unwrapped, bases, refs)
      if (refs.length > 0) followRefs(parsed, refs)
    } else if (task.kind === "export") {
      if (task.name === "*") {
        enqueueAll(task.filePath)
      } else if (task.name === "default" && parsed.defaultExportExpr) {
        const refs: RefUse[] = []
        const unwrapped = unwrapAst(parsed.defaultExportExpr)
        if (FUNC_NODE_TYPES.has(unwrapped.type)) collectFunctionBodyTokensAndRefs(unwrapped, bases, refs)
        else collectStringsAndRefs(unwrapped, bases, refs)
        if (refs.length > 0) followRefs(parsed, refs)
      } else if (parsed.reexports.has(task.name)) {
        const re = parsed.reexports.get(task.name)!
        const resolved = resolveCached(task.filePath, re.source)
        if (resolved) enqueueExport(resolved, re.imported)
      } else {
        const localName = parsed.localExports.get(task.name) ?? task.name
        const decls = parsed.localDecls.get(localName)
        if (decls && decls.length > 0) {
          const [progStart, progEnd] = nodeSpan(parsed.program)
          let foundTop = false
          for (const d of decls) {
            if (d.scopeStart === progStart && d.scopeEnd === progEnd) {
              enqueueDecl(task.filePath, d)
              foundTop = true
            }
          }
          if (!foundTop) for (const d of decls) enqueueDecl(task.filePath, d)
        } else {
          for (const src of parsed.exportAllSources) {
            const resolved = resolveCached(task.filePath, src)
            if (resolved) enqueueExport(resolved, task.name)
          }
        }
      }
    } else {
      const refs: RefUse[] = []
      const walkAll = (node: AstNode): void => {
        if (node.type === "CallExpression" && Array.isArray(node.arguments) && CLASS_CALLEE_NAMES.has(getCalleeName(node.callee) ?? "")) {
          for (const arg of node.arguments) if (isAstNode(arg)) collectStringsAndRefs(arg, bases, refs)
        } else if (node.type === "VariableDeclaration" && Array.isArray(node.declarations)) {
          for (const decl of node.declarations) {
            if (isAstNode(decl) && decl.type === "VariableDeclarator" && isAstNode(decl.init) && isClassConstInit(decl.init)) {
              collectStringsAndRefs(decl.init, bases, refs)
            }
          }
        } else if (node.type === "ReturnStatement" && isAstNode(node.argument) && isClassConstInit(node.argument)) {
          collectStringsAndRefs(node.argument, bases, refs)
        }
        forEachChildNode(node, walkAll)
      }
      walkAll(parsed.program)
      if (refs.length > 0) followRefs(parsed, refs)
      for (const src of parsed.exportAllSources) {
        const resolved = resolveCached(task.filePath, src)
        if (resolved) enqueueAll(resolved)
      }
    }
  }

  return [...bases].sort()
}

/** Drop singleton groups not involved in any non-self cross-claim and remap indices. */
export function pruneSingletonGroups(learned: LearnedGroups): LearnedGroups {
  const involved = new Set<number>()
  for (const [kStr, targets] of Object.entries(learned.crossClaims)) {
    const k = Number(kStr)
    const nonSelf = targets.filter((t) => t !== k)
    if (nonSelf.length === 0) continue
    involved.add(k)
    for (const t of nonSelf) involved.add(t)
  }
  const groups: string[][] = []
  const remap = new Map<number, number>()
  for (let i = 0; i < learned.groups.length; i++) {
    const members = learned.groups[i]
    if (members.length === 1 && !involved.has(i)) continue
    remap.set(i, groups.length)
    groups.push(members)
  }
  const crossClaims: Record<number, number[]> = {}
  for (const [kStr, targets] of Object.entries(learned.crossClaims)) {
    const oldK = Number(kStr)
    const newK = remap.get(oldK)
    if (newK === undefined) continue
    const mapped = targets
      .filter((t) => t !== oldK)
      .map((t) => remap.get(t))
      .filter((t): t is number => t !== undefined)
    if (mapped.length > 0) crossClaims[newK] = mapped
  }
  return { groups, crossClaims }
}

/**
 * Partition `tokens` into exact tailwind-merge equivalence classes and learn
 * asymmetric cross-group claims by probing the real `cn` in O(N * G) probes,
 * splitting any member whose cross-claims diverge from its representative.
 */
export function learnGroupClaims(tokens: string[], cn: CnFn): LearnedGroups {
  const known = [...new Set(tokens)].sort().filter((t) => t && cn(`${t} ${t}`) === t)
  const groups: string[][] = [], reps: string[] = []
  for (const t of known) {
    const idx = reps.findIndex((r) => cn(`${r} ${t}`) === t && cn(`${t} ${r}`) === r)
    if (idx >= 0) groups[idx].push(t)
    else { reps.push(t); groups.push([t]) }
  }

  const claimsFor = (tok: string, list: string[], self: number): number[] => {
    const out: number[] = []
    for (let j = 0; j < list.length; j++) if (j !== self && cn(`${list[j]} ${tok}`) === tok) out.push(j)
    return out
  }
  const buildCross = (list: string[]): Record<number, number[]> => {
    const map: Record<number, number[]> = {}
    for (let i = 0; i < list.length; i++) {
      const c = claimsFor(list[i], list, i)
      if (c.length > 0) map[i] = c
    }
    return map
  }

  let crossClaims = buildCross(reps)
  const involved = new Set<number>()
  for (const [k, vs] of Object.entries(crossClaims)) {
    involved.add(Number(k))
    for (const v of vs) involved.add(v)
  }

  let split = false
  const finalGroups: string[][] = []
  for (let i = 0; i < groups.length; i++) {
    const members = groups[i]
    if (members.length <= 1 || !involved.has(i)) { finalGroups.push(members); continue }
    const repKey = (crossClaims[i] ?? []).join(",")
    const kept = [members[0]], splits: string[] = []
    for (let m = 1; m < members.length; m++) {
      (claimsFor(members[m], reps, i).join(",") === repKey ? kept : splits).push(members[m])
    }
    finalGroups.push(kept)
    for (const s of splits) { finalGroups.push([s]); split = true }
  }

  if (split) crossClaims = buildCross(finalGroups.map((g) => g[0]))
  return { groups: finalGroups, crossClaims }
}

/** Emit a compact, group-compressed dependency-free resolver in TS or JS. */
export function emitGroupedResolverSource(learned: LearnedGroups, format: "ts" | "js" = "ts"): string {
  const t = (s: string) => (format === "ts" ? s : "")
  return [
    `const __twmG${t(": string[]")} = ${JSON.stringify(learned.groups.map((g) => g.join(" ")))};`,
    `const __twmC${t(": Record<number, number[]>")} = ${JSON.stringify(learned.crossClaims)};`,
    `const __twmSens${t(": string[]")} = ${JSON.stringify(ORDER_SENSITIVE_MODIFIERS)};`,
    `const __twmMap${t(": Record<string, number>")} = Object.create(null);for (let i = 0; i < __twmG.length; i++) {const ts = __twmG[i].split(" ");for (let j = 0; j < ts.length; j++) __twmMap[ts[j]] = i;}`,
    `const __twmSortMods = (m${t(": string[]")})${t(": string[]")} => {const o = [];let s = [];for (let i = 0; i < m.length; i++) {const v = m[i];if (v[0] === "[" || __twmSens.indexOf(v) >= 0) {if (s.length) {s.sort();o.push(...s);s = [];}o.push(v);} else s.push(v);}if (s.length) {s.sort();o.push(...s);}return o;};`,
    `const __twmParse = (t${t(": string")})${t(": [string[], boolean, string]")} => {const m = [];let bd = 0, pd = 0, st = 0;for (let i = 0; i < t.length; i++) {const c = t[i];if (bd === 0 && pd === 0 && c === ":") {m.push(t.slice(st, i));st = i + 1;continue;}if (c === "[") bd++;else if (c === "]") bd--;else if (c === "(") pd++;else if (c === ")") pd--;}let b = m.length === 0 ? t : t.slice(st);let imp = false;if (b.endsWith("!")) {b = b.slice(0, -1);imp = true;}else if (b.startsWith("!")) {b = b.slice(1);imp = true;}return [m, imp, b];};`,
    `const __twmResolve = (input${t(": string")})${t(": string")} => {const toks = input.trim().split(/\\s+/);if (toks.length === 1 && toks[0] === "") return "";const claimed = new Map();const out = [];for (let i = toks.length - 1; i >= 0; i--) {const t = toks[i];const [mods, imp, b] = __twmParse(t);const gid = __twmMap[b];const mid = __twmSortMods(mods).join(":") + (imp ? "!" : "");let inner = claimed.get(mid);const key = gid === undefined ? b : gid;if (inner && inner.has(key)) continue;if (!inner) {inner = new Set();claimed.set(mid, inner);}inner.add(key);if (gid !== undefined) {const c = __twmC[gid];if (c) for (let j = 0; j < c.length; j++) inner.add(c[j]);}out.push(t);}return out.reverse().join(" ");};`,
  ].join("\n")
}

function sortModifiers(mods: string[]): string[] {
  const out: string[] = []
  let seg: string[] = []
  for (const v of mods) {
    if (v[0] === "[" || ORDER_SENSITIVE_SET.has(v)) {
      if (seg.length) { seg.sort(); out.push(...seg); seg = [] }
      out.push(v)
    } else seg.push(v)
  }
  if (seg.length) { seg.sort(); out.push(...seg) }
  return out
}

/** Build an in-process resolver closure from learned groups without dynamic code evaluation. */
export function createResolver(learned: LearnedGroups): (input: string) => string {
  const tokenToGroup = new Map<string, number>()
  for (let i = 0; i < learned.groups.length; i++) {
    for (const tok of learned.groups[i]) tokenToGroup.set(tok, i)
  }
  return (input: string): string => {
    const trimmed = input.trim()
    if (!trimmed) return ""
    const toks = trimmed.split(/\s+/)
    const claimed = new Map<string, Set<number | string>>()
    const out: string[] = []
    for (let i = toks.length - 1; i >= 0; i--) {
      const t = toks[i]
      const { modifiers, important, base } = parseToken(t)
      const gid = tokenToGroup.get(base)
      const mid = sortModifiers(modifiers).join(":") + (important ? "!" : "")
      let inner = claimed.get(mid)
      const key = gid === undefined ? base : gid
      if (inner?.has(key)) continue
      if (!inner) { inner = new Set(); claimed.set(mid, inner) }
      inner.add(key)
      if (gid !== undefined) {
        const cross = learned.crossClaims[gid]
        if (cross) for (let j = 0; j < cross.length; j++) inner.add(cross[j])
      }
      out.push(t)
    }
    return out.reverse().join(" ")
  }
}

/** Learn the group-compressed claim table over `tokens` and emit a callable resolver. */
export function buildResolver(
  tokens: string[],
  cn: CnFn,
  options?: BuildResolverOptions,
): {
  claims: Map<string, string[]>
  groups: string[][]
  crossClaims: Record<number, number[]>
  source: string
  resolve: (input: string) => string
} {
  const useCache = Boolean(options?.cacheDir && options?.cnHash)
  const tokensHash = useCache ? computeTokensHash(tokens) : ""
  let learned = useCache ? readCachedGroups(options!.cacheDir!, options!.cnHash!, tokensHash) : null
  if (!learned) {
    learned = learnGroupClaims(tokens, cn)
    if (useCache) writeCachedGroups(options!.cacheDir!, options!.cnHash!, tokensHash, learned)
  }
  if (options?.pruneSingletons !== false) learned = pruneSingletonGroups(learned)

  const claims = new Map<string, string[]>()
  for (let i = 0; i < learned.groups.length; i++) {
    const claimedTokens = [...learned.groups[i]]
    for (const targetGid of learned.crossClaims[i] ?? []) claimedTokens.push(...learned.groups[targetGid])
    for (const tok of learned.groups[i]) claims.set(tok, claimedTokens)
  }
  return {
    claims,
    groups: learned.groups,
    crossClaims: learned.crossClaims,
    source: emitGroupedResolverSource(learned, "ts"),
    resolve: createResolver(learned),
  }
}

/** Verify the resolver matches the real `cn` on every observed divergence. */
export function validateResolver(
  resolve: (input: string) => string,
  divergences: Iterable<{ raw: string; merged: string }>,
): ResolverValidation {
  let total = 0, passed = 0
  const failures: ResolverValidation["failures"] = []
  for (const d of divergences) {
    total++
    const got = resolve(d.raw)
    if (got === d.merged) passed++
    else failures.push({ raw: d.raw, expected: d.merged, got })
  }
  return { total, passed, failed: total - passed, failures }
}

function emitInlineClsx(format: "ts" | "js"): string {
  if (format === "js") {
    return [
      `const __twmToVal = (mix) => {let k, y, str = "";if (typeof mix === "string" || typeof mix === "number") str += mix;else if (typeof mix === "object") {if (Array.isArray(mix)) {for (k = 0; k < mix.length; k++) {if (mix[k] && (y = __twmToVal(mix[k]))) {str && (str += " ");str += y;}}} else {for (y in mix) {if (mix[y]) {str && (str += " ");str += y;}}}}return str;};`,
      `const __twmClsx = (inputs) => {let i = 0, tmp, x, str = "";for (; i < inputs.length; i++) {if ((tmp = inputs[i]) && (x = __twmToVal(tmp))) {str && (str += " ");str += x;}}return str;};`,
    ].join("\n")
  }
  return [
    `const __twmToVal = (mix: unknown): string => {let str = "";if (typeof mix === "string" || typeof mix === "number") str += mix;else if (mix && typeof mix === "object") {if (Array.isArray(mix)) {for (let k = 0; k < mix.length; k++) {if (mix[k]) {const y = __twmToVal(mix[k]);if (y) {if (str) str += " ";str += y;}}}} else {const obj = mix as Record<string, unknown>;for (const y in obj) {if (obj[y]) {if (str) str += " ";str += y;}}}}return str;};`,
    `const __twmClsx = (inputs: unknown[]): string => {let str = "";for (let i = 0; i < inputs.length; i++) {if (inputs[i]) {const x = __twmToVal(inputs[i]);if (x) {if (str) str += " ";str += x;}}}return str;};`,
  ].join("\n")
}

const prependHelpers = (s: MagicString, sf: SourceFile, helpers: string): void => {
  const offset = directiveInsertOffset(sf)
  if (offset > 0) s.appendLeft(offset, `\n${helpers}`); else s.prependLeft(0, `${helpers}\n`)
}

const formatClsxPrefix = (existingClsx: string | null, isTs: boolean): string =>
  existingClsx && isTs ? `(${existingClsx} as (...args: unknown[]) => string)` : (existingClsx ?? "__twmClsx")
const hasRef = (node: Node, names: Set<string>, skip?: Set<Node>): boolean =>
  node.getDescendantsOfKind(SyntaxKind.Identifier).some((id) => names.has(id.getText()) && !skip?.has(id))
const hasExternalRef = (sf: SourceFile, skip: Set<Node>, names: Set<string>): boolean =>
  sf.getStatements().some((stmt) => !skip.has(stmt) && !Node.isImportDeclaration(stmt) && hasRef(stmt, names))

function removeMatchedImports(s: MagicString, sf: SourceFile): void {
  for (const imp of sf.getImportDeclarations()) {
    const spec = imp.getModuleSpecifierValue()
    if (!isMergePackage(spec) || imp.isTypeOnly()) continue
    const named = imp.getNamedImports()
    const keep = spec === "cn" ? named.filter((n) => n.isTypeOnly() || n.getName() === "clsx") : []
    if (!keep.some((n) => !n.isTypeOnly())) s.remove(imp.getStart(), imp.getEnd())
    else if (keep.length < named.length) {
      s.overwrite(imp.getStart(), imp.getEnd(), `import { ${keep.map((n) => n.getText()).join(", ")} } from ${JSON.stringify(spec)};`)
    }
  }
}

/** Collect statements transitively depending on removed imports and verify none are exported or used outside. */
function prepareRemoval(sf: SourceFile, cnStmt: Node, imported: Set<string>): { toRemove: Set<Node>; removed: Set<string> } | null {
  const removed = new Set(imported), toRemove = new Set<Node>()
  let changed = true
  while (changed) {
    changed = false
    for (const stmt of sf.getStatements()) {
      if (stmt === cnStmt || Node.isImportDeclaration(stmt) || toRemove.has(stmt) || !hasRef(stmt, removed)) continue
      toRemove.add(stmt)
      for (const name of getDeclaredNames(stmt)) removed.add(name)
      changed = true
    }
  }
  const skip = new Set<Node>([cnStmt, ...toRemove])
  for (const stmt of toRemove) {
    if (isExportedStatement(stmt)) return null
    const declared = new Set(getDeclaredNames(stmt))
    if (declared.size > 0 && hasExternalRef(sf, skip, declared)) return null
  }
  return hasExternalRef(sf, skip, removed) ? null : { toRemove, removed }
}

/**
 * Rewrite the cn module so it no longer imports tailwind-merge (or `cn`/`cn/config`/`cn/engine`),
 * handling Pattern B (re-export), Pattern C (direct factory export), and Pattern A (wrapper fn).
 * Returns `null` if any kept statement still references a removed binding.
 */
export function transformCnModule(
  source: string,
  sourceFile: SourceFile,
  exportName: string,
  resolverSource: string,
  format?: "ts" | "js",
): { code: string } | null {
  const resolvedFormat: "ts" | "js" =
    format ?? (/: (?:Record<|string|unknown|any)/.test(resolverSource) ? "ts" : "js")
  const isTs = resolvedFormat === "ts"
  const inputsParam = isTs ? "...inputs: unknown[]" : "...inputs"
  const { importedMergeNames, mergeBindings, variadicMergeBindings, factoryBindings } =
    findTailwindMergeBindings(sourceFile)
  const s = new MagicStringCtor(source)
  const withClsx = `${resolverSource}\n${emitInlineClsx(resolvedFormat)}`

  // Pattern B: direct re-export (`export { cn } from "cn"`).
  const reexportDecl = findMergeReexport(sourceFile, exportName)
  if (reexportDecl) {
    if (hasExternalRef(sourceFile, new Set([reexportDecl]), importedMergeNames)) return null
    s.overwrite(reexportDecl.getStart(), reexportDecl.getEnd(), `export function ${exportName}(${inputsParam}) { return __twmResolve(__twmClsx(inputs)); }`)
    removeMatchedImports(s, sourceFile)
    prependHelpers(s, sourceFile, withClsx)
    return { code: s.toString() }
  }

  // Pattern C: direct factory export (`export const cn = createCn(...)`).
  const factoryExport = findDirectFactoryExport(sourceFile, exportName, factoryBindings)
  if (factoryExport) {
    const cnStmt = statementOf(factoryExport.node)
    const plan = prepareRemoval(sourceFile, cnStmt, importedMergeNames)
    if (!plan) return null
    const initStart = factoryExport.call.getStart(), initEnd = factoryExport.call.getEnd()
    if (cnStmt.getDescendantsOfKind(SyntaxKind.Identifier).some((id) => plan.removed.has(id.getText()) && (id.getStart() < initStart || id.getEnd() > initEnd))) return null
    removeMatchedImports(s, sourceFile)
    for (const stmt of plan.toRemove) s.remove(stmt.getFullStart(), stmt.getEnd())
    const existingClsx = findFullClsxBinding(sourceFile)
    s.overwrite(initStart, initEnd, `(${inputsParam}) => __twmResolve(${formatClsxPrefix(existingClsx, isTs)}(inputs))`)
    prependHelpers(s, sourceFile, existingClsx ? resolverSource : withClsx)
    return { code: s.toString() }
  }

  // Pattern A: wrapper function calling `twMerge(clsx(inputs))` / `extendTailwindMerge(...)(...)` / `baseCn(...)`.
  const allCallable = new Set([...mergeBindings, ...variadicMergeBindings])
  const cn = allCallable.size > 0 ? findExport(sourceFile, exportName, allCallable) : null
  if (!cn) return null
  const cnStmt = statementOf(cn.node)
  const plan = prepareRemoval(sourceFile, cnStmt, importedMergeNames)
  if (!plan || hasRef(cnStmt, plan.removed, new Set<Node>(cn.mergeCalls.map((c) => c.getExpression())))) return null

  removeMatchedImports(s, sourceFile)
  for (const stmt of plan.toRemove) s.remove(stmt.getFullStart(), stmt.getEnd())
  const existingClsx = findFullClsxBinding(sourceFile)
  let needsInlineClsx = false
  for (const call of cn.mergeCalls) {
    const callee = call.getExpression(), arg = call.getArguments()[0]
    s.overwrite(callee.getStart(), callee.getEnd(), "__twmResolve")
    const alreadyWrapped = Node.isCallExpression(arg) && existingClsx !== null && Node.isIdentifier(arg.getExpression()) && arg.getExpression().getText() === existingClsx
    if (variadicMergeBindings.has(callee.getText()) && !alreadyWrapped) {
      if (!existingClsx) needsInlineClsx = true
      s.prependLeft(arg.getStart(), `${formatClsxPrefix(existingClsx, isTs)}([`)
      s.appendRight(arg.getEnd(), "])")
    }
  }
  prependHelpers(s, sourceFile, needsInlineClsx ? withClsx : resolverSource)
  return { code: s.toString() }
}

function findFullClsxBinding(sourceFile: SourceFile): string | null {
  for (const imp of sourceFile.getImportDeclarations()) {
    const spec = imp.getModuleSpecifierValue()
    if (spec !== "clsx" && spec !== "cn") continue
    for (const named of imp.getNamedImports()) {
      if (named.isTypeOnly()) continue
      const name = named.getName()
      if (name === "clsx" || (spec === "clsx" && name === "default")) {
        return named.getAliasNode()?.getText() ?? name
      }
    }
    if (spec === "clsx") {
      const def = imp.getDefaultImport()
      if (def) return def.getText()
    }
  }
  return null
}

function findMergeReexport(sourceFile: SourceFile, exportName: string): ExportDeclaration | null {
  for (const exp of sourceFile.getExportDeclarations()) {
    if (exp.isTypeOnly()) continue
    const spec = exp.getModuleSpecifierValue()
    if (!spec || !isMergePackage(spec)) continue
    const named = exp.getNamedExports()
    if (named.length !== 1 || named[0].isTypeOnly()) continue
    const entry = named[0]
    if (MERGE_EXPORT_NAMES.has(entry.getName()) && (entry.getAliasNode()?.getText() ?? entry.getName()) === exportName) {
      return exp
    }
  }
  return null
}

function findExportedVarDecl(sf: SourceFile, exportName: string): VariableDeclaration | null {
  for (const stmt of sf.getVariableStatements()) {
    if (!stmt.isExported()) continue
    const hit = stmt.getDeclarations().find((d) => Node.isIdentifier(d.getNameNode()) && d.getNameNode().getText() === exportName)
    if (hit) return hit
  }
  return null
}

function findDirectFactoryExport(sf: SourceFile, exportName: string, factoryBindings: Set<string>): { node: VariableDeclaration; call: CallExpression } | null {
  if (factoryBindings.size === 0) return null
  const decl = findExportedVarDecl(sf, exportName)
  const init = decl?.getInitializer()
  return decl && init && Node.isCallExpression(init) && Node.isIdentifier(init.getExpression()) && factoryBindings.has(init.getExpression().getText())
    ? { node: decl, call: init } : null
}

const isNamedDecl = (stmt: Node) =>
  Node.isFunctionDeclaration(stmt) || Node.isClassDeclaration(stmt) ||
  Node.isTypeAliasDeclaration(stmt) || Node.isInterfaceDeclaration(stmt) || Node.isEnumDeclaration(stmt)
const getDeclaredNames = (stmt: Node): string[] =>
  Node.isVariableStatement(stmt) ? stmt.getDeclarations().map((d) => d.getName())
    : isNamedDecl(stmt) && stmt.getName() ? [stmt.getName()!] : []
const isExportedStatement = (stmt: Node): boolean =>
  ((Node.isVariableStatement(stmt) || isNamedDecl(stmt)) && stmt.isExported()) ||
  Node.isExportDeclaration(stmt) || Node.isExportAssignment(stmt)

function findTailwindMergeBindings(sf: SourceFile) {
  const importedMergeNames = new Set<string>(), mergeBindings = new Set<string>()
  const variadicMergeBindings = new Set<string>(), factoryBindings = new Set<string>()
  for (const imp of sf.getImportDeclarations()) {
    if (imp.isTypeOnly()) continue
    const spec = imp.getModuleSpecifierValue()
    if (!isMergePackage(spec)) continue
    const def = imp.getDefaultImport()
    if (def) { importedMergeNames.add(def.getText()); mergeBindings.add(def.getText()) }
    for (const named of imp.getNamedImports()) {
      if (named.isTypeOnly()) continue
      const importedName = named.getName()
      if (spec === "cn" && importedName === "clsx") continue
      const localName = named.getAliasNode()?.getText() ?? importedName
      importedMergeNames.add(localName)
      if (MERGE_FACTORY_NAMES.has(importedName)) {
        factoryBindings.add(localName)
        const target = importedName === "createCn" ? variadicMergeBindings : mergeBindings
        for (const stmt of sf.getVariableStatements()) {
          if (stmt.isExported()) continue
          for (const decl of stmt.getDeclarations()) {
            const init = decl.getInitializer(), nameNode = decl.getNameNode()
            if (init && Node.isCallExpression(init) && Node.isIdentifier(init.getExpression()) && init.getExpression().getText() === localName && Node.isIdentifier(nameNode)) {
              target.add(nameNode.getText())
            }
          }
        }
      } else (spec === "cn" && importedName === "cn" ? variadicMergeBindings : mergeBindings).add(localName)
    }
  }
  return { importedMergeNames, mergeBindings, variadicMergeBindings, factoryBindings }
}

function findExport(sf: SourceFile, exportName: string, mergeBindings: Set<string>): { node: FunctionDeclaration | VariableDeclaration; mergeCalls: CallExpression[] } | null {
  let exportNode: FunctionDeclaration | VariableDeclaration | null =
    sf.getFunctions().find((fn) => fn.getName() === exportName && fn.isExported()) ?? findExportedVarDecl(sf, exportName)
  if (!exportNode) {
    // Support separate declaration + export list: `function cn(...) {} export { cn }`
    for (const exp of sf.getExportDeclarations()) {
      if (exp.isTypeOnly() || exp.getModuleSpecifierValue()) continue
      const match = exp.getNamedExports().find((sp) => !sp.isTypeOnly() && (sp.getAliasNode()?.getText() ?? sp.getName()) === exportName)
      if (!match) continue
      const local = match.getName()
      exportNode = sf.getFunction(local) ?? sf.getVariableDeclaration(local) ?? null
      if (exportNode) break
    }
  }
  if (!exportNode) return null
  const mergeCalls = exportNode.getDescendantsOfKind(SyntaxKind.CallExpression).filter((c) => {
    const expr = c.getExpression()
    return Node.isIdentifier(expr) && mergeBindings.has(expr.getText())
  })
  if (mergeCalls.length === 0 || mergeCalls.some((c) => c.getArguments().length !== 1 || Node.isSpreadElement(c.getArguments()[0]))) return null
  return { node: exportNode, mergeCalls }
}

function statementOf(node: Node): Node {
  let cur: Node = node
  while (!Node.isStatement(cur) && cur.getParent()) cur = cur.getParent()!
  return cur
}
