import { Node, SyntaxKind, type Node as MorphNode } from "ts-morph"
import type { StaticArg } from "./ir"

/**
 * Returns the statically-known clsx-rendered value for a node, or null when the
 * value is not provably constant.
 *
 * The fold set is deliberately smaller than the divergence engine's: it only
 * proves values that appear in the source itself, never cross-module. It covers
 *   - string / numeric / boolean literals
 *   - no-substitution and all-static template literals (`` `size-9` ``)
 *   - array literals whose elements are static  -> clsx flattens them
 *   - object literals whose keys are static and values statically truthy
 * Anything else — identifiers, calls, props — is dynamic here (the call-site
 * threaded pass resolves those) and safety beats coverage.
 */
export function asStatic(node: MorphNode): StaticArg | null {
  return staticPrimitive(node, 0)
}

function staticPrimitive(node: MorphNode, depth: number): StaticArg | null {
  if (depth > 32) return null
  if (Node.isStringLiteral(node)) return node.getLiteralValue()
  if (Node.isNoSubstitutionTemplateLiteral(node)) return node.getLiteralValue()
  if (Node.isTemplateExpression(node)) {
    const parts: string[] = []
    if (node.getHead().getLiteralText() !== "") parts.push(node.getHead().getLiteralText())
    for (const span of node.getTemplateSpans()) {
      const value = staticPrimitive(span.getExpression(), depth + 1)
      if (typeof value !== "string") return null
      parts.push(value)
      parts.push(span.getLiteral().getLiteralText())
    }
    return parts.join("")
  }
  if (Node.isNumericLiteral(node)) return node.getLiteralValue()
  if (node.getKind() === SyntaxKind.TrueKeyword) return true
  if (node.getKind() === SyntaxKind.FalseKeyword) return false
  if (Node.isParenthesizedExpression(node)) return staticPrimitive(node.getExpression(), depth + 1)
  if (Node.isAsExpression(node) || Node.isTypeAssertion(node) || Node.isNonNullExpression(node)) {
    return staticPrimitive(node.getExpression(), depth + 1)
  }
  if (Node.isArrayLiteralExpression(node)) {
    const parts: string[] = []
    for (const element of node.getElements()) {
      if (Node.isSpreadElement(element)) return null
      const value = staticPrimitive(element, depth + 1)
      if (value === null) return null
      const rendered = renderAtomic(value)
      if (rendered !== null) parts.push(rendered)
    }
    return parts.join(" ")
  }
  if (Node.isObjectLiteralExpression(node)) {
    const parts: string[] = []
    for (const prop of node.getProperties()) {
      if (!Node.isPropertyAssignment(prop)) return null
      const keyNode = prop.getNameNode()
      let key: string | null
      if (Node.isComputedPropertyName(keyNode)) {
        const keyExpr = keyNode.getExpression()
        key = Node.isStringLiteral(keyExpr) || Node.isNoSubstitutionTemplateLiteral(keyExpr)
          ? keyExpr.getLiteralValue()
          : null
      } else if (Node.isStringLiteral(keyNode)) {
        key = keyNode.getLiteralValue()
      } else {
        key = keyNode.getText()
      }
      if (key === null) return null
      const init = prop.getInitializer()
      if (!init) return null
      const value = staticPrimitive(init, depth + 1)
      if (value === null) return null
      if (isTruthyAtomic(value)) parts.push(key)
    }
    return parts.join(" ")
  }
  return null
}

/** The string a static clsx atomic contributes, or null when it contributes nothing. */
function renderAtomic(value: StaticArg): string | null {
  if (typeof value === "boolean") return null
  if (!value) return null
  return String(value)
}

/** clsx/classnames truthiness for a static primitive. */
function isTruthyAtomic(value: StaticArg): boolean {
  if (typeof value === "boolean") return value
  if (value === null) return false
  if (value === "") return false
  if (typeof value === "number") return value !== 0
  return true
}