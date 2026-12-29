import { describe, expect, test } from "bun:test"
import MagicString from "magic-string"
import { Project } from "ts-morph"
import { transform } from "../../src/index"
import { ensureClsxImport, elideImports, findClsxBinding } from "../../src/transform/elide"
import { cn } from "../../playground/src/lib/utils"

describe("import elision", () => {
  test("removes a sole cn import when every call folds", () => {
    const { code, importsElided } = transform(
      `import { cn } from "@/lib/utils"\n\nexport const a = cn("px-4", "px-6")\n`,
      "/sole.tsx",
      cn,
    )
    expect(code).not.toContain("import { cn }")
    expect(code).toContain('export const a = "px-6"')
    expect(importsElided).toBe(true)
  })

  test("keeps the import when a dynamic call remains", () => {
    const { code } = transform(
      'import { cn } from "@/lib/utils"\n\nexport const a = cn("px-4", "px-6")\n\nexport function f(x: { className?: string }) {\n  return cn("base", x.className)\n}\n',
      "/mixed.tsx",
      cn,
    )
    expect(code).toContain('import { cn }')
    expect(code).toContain('const a = "px-6"')
  })

  test("keeps the import when cn is re-exported", () => {
    const { code } = transform(
      `import { cn } from "@/lib/utils"\n\nexport const a = cn("px-4", "px-6")\n\nexport { cn }\n`,
      "/reexport.tsx",
      cn,
    )
    expect(code).toContain("export { cn }")
    expect(code).toContain('const a = "px-6"')
  })

  test("keeps the import when cn is passed as a value", () => {
    const { code } = transform(
      `import { cn } from "@/lib/utils"\n\nexport const a = cn("px-4", "px-6")\n\nexport const f = wrap(cn)\n`,
      "/value.tsx",
      cn,
    )
    expect(code).toContain("wrap(cn)")
    expect(code).toContain('const a = "px-6"')
  })

  test("removes a sole twMerge import when it folds", () => {
    const { code } = transform(
      `import { twMerge } from "tailwind-merge"\n\nexport const a = twMerge("px-4", "px-6")\n`,
      "/twmerge.tsx",
      cn,
    )
    expect(code).not.toContain("import { twMerge }")
    expect(code).toContain('export const a = "px-6"')
  })

  test("keeps the import when two merges fold beside a used clause", () => {
    // Conservative: multiple droppable merge specifiers sharing a declaration
    // with another live clause are left alone rather than partially rewritten.
    const { code } = transform(
      `import { cn, twMerge, identity } from "@/lib/utils"\n\nexport const a = cn("px-4", "px-6")\n\nexport const b = twMerge("py-2", "py-4")\n\nexport const c = identity(1)\n`,
      "/two-merges.tsx",
      cn,
    )
    expect(code).toContain("import { cn, twMerge, identity }")
    expect(code).toContain('const a = "px-6"')
    expect(code).toContain('const b = "py-4"')
  })

  test("removes just the cn specifier when a sibling clause is still live", () => {
    const { code } = transform(
      `import { cn, identity } from "@/lib/utils"\n\nexport const a = cn("px-4", "px-6")\n\nexport const c = identity(1)\n`,
      "/one-live-sibling.tsx",
      cn,
    )
    expect(code).not.toContain("cn")
    expect(code).toContain("import { identity }")
    expect(code).toContain('const a = "px-6"')
  })

  test("keeps a default import named cn (conservative: named-imports only)", () => {
    const { code, importsElided } = transform(
      `import cn from "@/lib/utils"\n\nexport const a = cn("px-4", "px-6")\n`,
      "/default-cn.tsx",
      cn,
    )
    expect(code).toContain("import cn from")
    expect(code).toContain('const a = "px-6"')
    expect(importsElided).toBe(false)
  })

  test("keeps the import when cn is passed as an argument to a folded call", () => {
    const src = `import { cn } from "@/lib/utils"\n\nexport const out = wrap(cn)\n`
    const project = new Project({ useInMemoryFileSystem: true })
    const sf = project.createSourceFile("/arg-vs-callee.tsx", src, { overwrite: true })
    const call = sf.getDescendants().find((n) => n.getText() === "wrap(cn)")!
    const s = new MagicString(src)
    const changed = elideImports(s, src, sf, [], [`${call.getStart()}:${call.getEnd()}`])
    expect(changed).toBe(false)
    expect(s.toString()).toContain('import { cn } from "@/lib/utils"')
  })

  test("removes an aliased named import when its calls fold", () => {
    const { code, importsElided } = transform(
      `import { cn as merge } from "@/lib/utils"\n\nexport const a = merge("px-4", "px-6")\n`,
      "/aliased-cn.tsx",
      cn,
    )
    expect(code).not.toContain("import")
    expect(code).toContain('export const a = "px-6"')
    expect(importsElided).toBe(true)
  })
})

describe("findClsxBinding / ensureClsxImport", () => {
  function bindingFor(source: string): string | null {
    const project = new Project({ useInMemoryFileSystem: true })
    const sf = project.createSourceFile("/a.tsx", source, { overwrite: true })
    return findClsxBinding(sf)
  }

  test("recognizes clsx from clsx, clsx/lite, cn, and cn/lite", () => {
    expect(bindingFor(`import { clsx } from "clsx"`)).toBe("clsx")
    expect(bindingFor(`import clsx from "clsx"`)).toBe("clsx")
    expect(bindingFor(`import { clsx } from "clsx/lite"`)).toBe("clsx")
    expect(bindingFor(`import { clsx } from "cn"`)).toBe("clsx")
    expect(bindingFor(`import { clsx as cx } from "cn"`)).toBe("cx")
    expect(bindingFor(`import { clsx } from "cn/lite"`)).toBe("clsx")
    expect(bindingFor(`import clsx from "cn/lite"`)).toBe("clsx")
    expect(bindingFor(`import { clsx as join } from "cn/lite"`)).toBe("join")
  })

  test("ignores type-only clsx imports", () => {
    expect(bindingFor(`import type { clsx } from "clsx"`)).toBeNull()
    expect(bindingFor(`import { type clsx } from "clsx"`)).toBeNull()
    expect(bindingFor(`import type clsx from "clsx"`)).toBeNull()
    expect(bindingFor(`import type { clsx } from "cn/lite"`)).toBeNull()
    expect(bindingFor(`import { type clsx } from "cn"`)).toBeNull()
  })

  test("does not mistake cn imports for clsx", () => {
    expect(bindingFor(`import { cn } from "cn"`)).toBeNull()
    expect(bindingFor(`import cn from "cn"`)).toBeNull()
    expect(bindingFor(`import { twMerge } from "cn"`)).toBeNull()
  })

  test("ensureClsxImport defaults to clsx and accepts custom module", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    const src = `export const x = 1;\n`
    const sf1 = project.createSourceFile("/one.tsx", src, { overwrite: true })
    const s1 = new MagicString(src)
    ensureClsxImport(s1, sf1)
    expect(s1.toString()).toBe(`import { clsx } from "clsx";\nexport const x = 1;\n`)

    const sf2 = project.createSourceFile("/two.tsx", src, { overwrite: true })
    const s2 = new MagicString(src)
    ensureClsxImport(s2, sf2, "cn/lite")
    expect(s2.toString()).toBe(`import { clsx } from "cn/lite";\nexport const x = 1;\n`)
  })
})
