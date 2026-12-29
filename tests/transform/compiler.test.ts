import { describe, expect, test } from "bun:test"
import { createCompiler } from "../../src/index"
import { cn } from "../../playground/src/lib/utils"

describe("createCompiler", () => {
  test("reuses one project while replacing a module's source", () => {
    const compiler = createCompiler()
    const filePath = "/button.tsx"

    const first = compiler.transform(
      `import { cn } from "tailwind-merge"\nexport const button = cn("px-4", "px-6")`,
      filePath,
      cn,
    )
    const second = compiler.transform(
      `import { cn } from "tailwind-merge"\nexport const button = cn("py-2", "py-4")`,
      filePath,
      cn,
    )

    expect(first.code).toContain('"px-6"')
    expect(second.code).toContain('"py-4"')
    expect(compiler.project.getSourceFileOrThrow(filePath).getText()).toContain('"py-4"')
  })
})
