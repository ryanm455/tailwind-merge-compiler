import {
  Node,
  SyntaxKind,
  type Identifier,
  type ImportDeclaration,
  type ImportSpecifier,
  type SourceFile,
} from "ts-morph"
import type MagicString from "magic-string"
import { MERGE_FN_NAMES } from "../analyzer/calls"
import type { MergeCall } from "../analyzer/ir"
import { isClsxPackage } from "../analyzer/packages"

/**
 * Remove cn imports made dead by folding. A binding is dropped only when every
 * remaining identifier with its local name is the import specifier itself or the
 * callee of a folded call.
 */
export function elideImports(
  s: MagicString,
  source: string,
  sourceFile: SourceFile,
  calls: MergeCall[],
  extraCompiled: Iterable<string> = [],
): boolean {
  const folded = new Set(calls.filter((c) => c.staticArgs !== null).map((c) => `${c.start}:${c.end}`))
  for (const range of extraCompiled) folded.add(range)
  const excluded = new Set<string>()
  const elidables: ImportSpecifier[] = []
  let changed = false

  for (const decl of sourceFile.getImportDeclarations()) {
    const specifiers = decl.getNamedImports()
    const merges = specifiers.filter((sp) => MERGE_FN_NAMES.has(sp.getName()))
    if (merges.length === 0) continue

    const bindingNodes = bindingIdentifiers(decl)
    for (const n of bindingNodes) excluded.add(`${n.getPos()}:${n.getEnd()}`)

    const droppable = merges.filter(
      (sp) => !hasRemainingReferences(sourceFile, sp.getAliasNode()?.getText() ?? sp.getName(), folded, excluded),
    )
    if (droppable.length === 0) continue

    const onlyClauses = specifiers.length === merges.length && bindingNodes.length === specifiers.length
    if (onlyClauses && droppable.length === merges.length) {
      const end = decl.getEnd()
      const nl = source[end] === "\r" && source[end + 1] === "\n" ? 2 : source[end] === "\n" ? 1 : 0
      s.remove(decl.getStart(), end + nl)
      changed = true
    } else if (droppable.length === 1) {
      elidables.push(droppable[0])
    }
  }

  for (const sp of elidables) {
    removeSpecifier(s, source, sp)
    changed = true
  }
  return changed
}

function hasRemainingReferences(
  sourceFile: SourceFile,
  localName: string,
  folded: Set<string>,
  excluded: Set<string>,
): boolean {
  for (const id of sourceFile.getDescendantsOfKind(SyntaxKind.Identifier)) {
    if (id.getText() !== localName || excluded.has(`${id.getPos()}:${id.getEnd()}`)) continue
    const parent = id.getParent()
    if (
      parent &&
      Node.isCallExpression(parent) &&
      parent.getExpression() === id &&
      folded.has(`${parent.getStart()}:${parent.getEnd()}`)
    ) {
      continue
    }
    return true
  }
  return false
}

function bindingIdentifiers(decl: ImportDeclaration): Identifier[] {
  const out: Identifier[] = []
  for (const sp of decl.getNamedImports()) {
    const localName = sp.getAliasNode() ?? sp.getNameNode()
    if (Node.isIdentifier(localName)) out.push(localName)
  }
  const dflt = decl.getDefaultImport()
  if (dflt) out.push(dflt)
  return out
}

function removeSpecifier(s: MagicString, source: string, sp: ImportSpecifier): void {
  const start = sp.getStart()
  const end = sp.getEnd()
  let before = start - 1
  while (before >= 0 && /\s/.test(source[before])) before--
  if (before >= 0 && source[before] === ",") {
    let wsStart = before
    while (wsStart > 0 && /\s/.test(source[wsStart - 1])) wsStart--
    s.remove(wsStart, end)
    return
  }
  let after = end
  while (after < source.length && /\s/.test(source[after])) after++
  if (after < source.length && source[after] === ",") {
    let endReach = after + 1
    while (endReach < source.length && /\s/.test(source[endReach])) endReach++
    s.remove(start, endReach)
    return
  }
  s.remove(start, end)
}

/** Find an existing local value binding name for `clsx` imported in the file. */
export function findClsxBinding(sourceFile: SourceFile): string | null {
  for (const decl of sourceFile.getImportDeclarations()) {
    if (decl.isTypeOnly()) continue
    const spec = decl.getModuleSpecifierValue()
    const isClsx = isClsxPackage(spec)
    if (!isClsx && spec !== "cn") continue
    for (const sp of decl.getNamedImports()) {
      if (sp.isTypeOnly()) continue
      const name = sp.getName()
      if (name === "clsx" || (isClsx && name === "default")) return sp.getAliasNode()?.getText() ?? name
    }
    const dflt = isClsx ? decl.getDefaultImport() : undefined
    if (dflt) return dflt.getText()
  }
  return null
}

/** Ensure `clsx` is imported in `s`, inserting after any leading directives. */
export function ensureClsxImport(s: MagicString, sourceFile: SourceFile, clsxModule = "clsx"): void {
  if (findClsxBinding(sourceFile) !== null) return
  const importLine = `import { clsx } from ${JSON.stringify(clsxModule)};\n`
  const firstImport = sourceFile.getImportDeclarations()[0]
  if (firstImport) {
    s.appendLeft(firstImport.getStart(), importLine)
    return
  }
  const insertAt = directiveInsertOffset(sourceFile)
  s.appendLeft(insertAt, insertAt > 0 ? `\n${importLine}` : importLine)
}

/** Byte offset just past the last leading `"use …"` directive (0 = top of file). */
export function directiveInsertOffset(sourceFile: SourceFile): number {
  let offset = 0
  for (const stmt of sourceFile.getStatements()) {
    if (Node.isExpressionStatement(stmt)) {
      const expr = stmt.getExpression()
      if (Node.isStringLiteral(expr) && /^use\s+/.test(expr.getLiteralValue())) {
        offset = stmt.getEnd()
        continue
      }
    }
    break
  }
  return offset
}
