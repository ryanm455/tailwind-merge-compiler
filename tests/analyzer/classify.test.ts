import { describe, expect, test } from "bun:test"
import { Project, SyntaxKind } from "ts-morph"
import { asStatic } from "../../src/analyzer/classify"

function firstOfKind(source: string, kind: SyntaxKind) {
  const project = new Project()
  const sf = project.createSourceFile("x.ts", source)
  return sf.getDescendantsOfKind(kind)[0]
}

describe("asStatic", () => {
  test("string literal is static", () => {
    const node = firstOfKind(`const a = "px-4"`, SyntaxKind.StringLiteral)
    expect(asStatic(node)).toBe("px-4")
  })

  test("no-substitution template literal is static", () => {
    const node = firstOfKind("const a = `size-9`", SyntaxKind.NoSubstitutionTemplateLiteral)
    expect(asStatic(node)).toBe("size-9")
  })

  test("numeric literal is static", () => {
    const node = firstOfKind("const a = 12", SyntaxKind.NumericLiteral)
    expect(asStatic(node)).toBe(12)
  })

  test("boolean literal is static", () => {
    const node = firstOfKind("const a = true", SyntaxKind.TrueKeyword)
    expect(asStatic(node)).toBe(true)
  })

  test("literal wrapped in parens is static", () => {
    const node = firstOfKind('const a = ("px-4")', SyntaxKind.StringLiteral)
    expect(asStatic(node.getParent()!)).toBe("px-4")
  })

  test("template with a substitution is static when every substitution is static", () => {
    const node = firstOfKind('const a = `p-${"23"}`', SyntaxKind.TemplateExpression)
    expect(asStatic(node)).toBe("p-23")
  })

  test("template with an unknown substitution is dynamic", () => {
    const node = firstOfKind("const a = `p-${size}`", SyntaxKind.TemplateExpression)
    expect(asStatic(node)).toBeNull()
  })

  test("concatenation is dynamic, even between two literals", () => {
    const node = firstOfKind('const a = "p-" + "23"', SyntaxKind.BinaryExpression)
    expect(asStatic(node)).toBeNull()
  })

  test("identifier bound to a const initializer is dynamic", () => {
    const node = firstOfKind('const x = "px-4"; const a = x', SyntaxKind.Identifier)
    expect(asStatic(node)).toBeNull()
  })

  test("identifier bound to a mutable variable is dynamic", () => {
    const node = firstOfKind('let x = "-23"; const a = "p" + x', SyntaxKind.Identifier)
    expect(asStatic(node)).toBeNull()
  })

  test("and-expression is dynamic (no control-flow evaluation)", () => {
    const node = firstOfKind('const x = true; const a = x && "y"', SyntaxKind.BinaryExpression)
    expect(asStatic(node)).toBeNull()
  })

  test("call expression is dynamic", () => {
    const node = firstOfKind("const a = getClasses()", SyntaxKind.CallExpression)
    expect(asStatic(node)).toBeNull()
  })

  test("object literal: computed keys stay dynamic, literal keys fold when truthy", () => {
    const computed = firstOfKind('const a = cn({ [variableAsClass]: true })', SyntaxKind.ObjectLiteralExpression)
    expect(asStatic(computed)).toBeNull()
    const literal = firstOfKind('const a = cn({ "px-4": true })', SyntaxKind.ObjectLiteralExpression)
    expect(asStatic(literal)).toBe("px-4")
    const literalKey = firstOfKind('const a = cn({ px_4: true })', SyntaxKind.ObjectLiteralExpression)
    expect(asStatic(literalKey)).toBe("px_4")
  })

  test("object literal: falsey values are omitted (clsx semantics)", () => {
    const node = firstOfKind('const a = cn({ "px-4": false, "py-2": "" })', SyntaxKind.ObjectLiteralExpression)
    expect(asStatic(node)).toBe("")
  })
})
