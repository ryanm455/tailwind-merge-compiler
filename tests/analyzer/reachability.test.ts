import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Project } from "ts-morph"
import {
  computeReachableFiles,
  extractModuleSpecifiers,
  findEntryFiles,
  isTestFile,
} from "../../src/analyzer/reachability"
import {
  createFastResolver,
  discoverWorkspaceContext,
  extractSpecifiersFast,
} from "../../src/analyzer/fastScan"
import { analyzeFile, analyzeProject } from "../../src/analyzer/analyze"

describe("module reachability from entry points", () => {
  test("dynamic import() is detected and included in reachable set", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/app/page.tsx",
      `
      import dynamic from "next/dynamic";
      const Heavy = dynamic(() => import("../components/Heavy"));
      export default function Page() {
        return <Heavy />;
      }
      `,
    )
    project.createSourceFile(
      "/components/Heavy.tsx",
      `
      import { cn } from "tailwind-merge";
      export default function Heavy() {
        return <div className={cn("p-4", "font-bold")} />;
      }
      `,
    )
    project.createSourceFile(
      "/components/Unused.tsx",
      `
      import { cn } from "tailwind-merge";
      export function Unused() {
        return <div className={cn("m-4")} />;
      }
      `,
    )

    const entries = findEntryFiles(project)
    expect(entries).toEqual(["/app/page.tsx"])

    const reachable = computeReachableFiles(project, entries)
    expect(reachable.has("/app/page.tsx")).toBe(true)
    expect(reachable.has("/components/Heavy.tsx")).toBe(true)
    expect(reachable.has("/components/Unused.tsx")).toBe(false)
  })

  test("unimported component is excluded and counted in warning list", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/app/page.tsx",
      `
      import { Button } from "../components/Button";
      export default function Page() {
        return <Button />;
      }
      `,
    )
    project.createSourceFile(
      "/components/Button.tsx",
      `
      import { cn } from "tailwind-merge";
      export function Button() {
        return <button className={cn("px-4")} />;
      }
      `,
    )
    project.createSourceFile(
      "/components/DeadComponent.tsx",
      `
      import { cn } from "tailwind-merge";
      export function DeadComponent() {
        return <div className={cn("text-red-500")} />;
      }
      `,
    )

    const entries = findEntryFiles(project)
    const reachable = computeReachableFiles(project, entries)

    expect(reachable.has("/components/Button.tsx")).toBe(true)
    expect(reachable.has("/components/DeadComponent.tsx")).toBe(false)

    // Check excluded files containing cn()
    const excludedWithCn: { file: string; count: number }[] = []
    for (const sf of project.getSourceFiles()) {
      const fp = sf.getFilePath()
      if (!reachable.has(fp) && !isTestFile(fp)) {
        const rep = analyzeFile(sf)
        if (rep.calls.length > 0) {
          excludedWithCn.push({ file: fp, count: rep.calls.length })
        }
      }
    }

    expect(excludedWithCn).toHaveLength(1)
    expect(excludedWithCn[0].file).toBe("/components/DeadComponent.tsx")
    expect(excludedWithCn[0].count).toBe(1)
  })

  test("barrel re-exports follow transitive chains", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile(
      "/app/page.tsx",
      `
      import { Card } from "../components";
      export default function Page() {
        return <Card />;
      }
      `,
    )
    project.createSourceFile(
      "/components/index.ts",
      `
      export * from "./Card";
      export * from "./Ignored";
      `,
    )
    project.createSourceFile(
      "/components/Card.tsx",
      `
      import { cn } from "tailwind-merge";
      export function Card() {
        return <div className={cn("card")} />;
      }
      `,
    )
    project.createSourceFile(
      "/components/Ignored.tsx",
      `
      export function Ignored() { return null; }
      `,
    )

    const entries = findEntryFiles(project)
    const reachable = computeReachableFiles(project, entries)

    expect(reachable.has("/app/page.tsx")).toBe(true)
    expect(reachable.has("/components/index.ts")).toBe(true)
    expect(reachable.has("/components/Card.tsx")).toBe(true)
    expect(reachable.has("/components/Ignored.tsx")).toBe(true)
  })

  test("test files are excluded from entry points", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile("/app/page.tsx", `export default function Page() {}`)
    project.createSourceFile("/app/page.test.tsx", `import Page from "./page";`)
    project.createSourceFile("/tests/app.spec.ts", `test("renders", () => {});`)

    const entries = findEntryFiles(project)
    expect(entries).toEqual(["/app/page.tsx"])
  })

  test("analyzeProject with includeFiles restricts analysis", () => {
    const project = new Project({ useInMemoryFileSystem: true })
    project.createSourceFile("/app/page.tsx", `import { cn } from "tailwind-merge"; cn("a");`)
    project.createSourceFile("/unreached.tsx", `import { cn } from "tailwind-merge"; cn("b");`)

    const reachable = new Set(["/app/page.tsx"])
    const reports = analyzeProject(project, { includeFiles: reachable })

    expect(reports).toHaveLength(1)
    expect(reports[0].file).toBe("/app/page.tsx")
  })
})

describe("fastScan (oxc-parser + oxc-resolver)", () => {
  test("extractSpecifiersFast extracts static imports, re-exports, dynamic import(), require(), and import equals", () => {
    const source = `
      import defaultExp, { a, b as c } from "./static";
      import type { Foo } from "./type-only";
      import "./side-effect";
      export { x, y } from "./reexport";
      export * from "./barrel";
      export type { Bar } from "./type-reexport";
      import legacy = require("./legacy");
      const lazy = () => import("./dynamic");
      const lazyTpl = () => import(\`./dynamic-tpl\`);
      const ignoredDyn = import("./" + name);
      const cjs = require("./commonjs");
      const cjsTpl = require(\`./commonjs-tpl\`);
      const ignoredMember = obj.require("./not-a-require");
      export { defaultExp, a, c, legacy, lazy, lazyTpl, ignoredDyn, cjs, cjsTpl, ignoredMember };
    `
    const specs = extractSpecifiersFast(source, "/app/example.tsx")
    expect(specs).toEqual([
      "./static",
      "./type-only",
      "./side-effect",
      "./reexport",
      "./barrel",
      "./type-reexport",
      "./legacy",
      "./dynamic",
      "./dynamic-tpl",
      "./commonjs",
      "./commonjs-tpl",
    ])

    const project = new Project({ useInMemoryFileSystem: true })
    const sf = project.createSourceFile("/app/example.tsx", source)
    expect(extractModuleSpecifiers(sf)).toEqual(specs)
  })

  test("createFastResolver resolves .js extension alias to .ts/.tsx", () => {
    const root = mkdtempSync(path.join(tmpdir(), "twmc-fast-resolve-"))
    try {
      mkdirSync(path.join(root, "src"), { recursive: true })
      writeFileSync(
        path.join(root, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { moduleResolution: "bundler" } }),
      )
      writeFileSync(path.join(root, "src/helper.ts"), "export const x = 1\n")
      writeFileSync(path.join(root, "src/view.tsx"), "export const View = () => null\n")
      const entry = path.join(root, "src/entry.ts")
      writeFileSync(entry, "")

      const resolver = createFastResolver(path.join(root, "tsconfig.json"))
      expect(resolver.resolveFileSync(entry, "./helper.js").path).toBe(
        realpathSync(path.join(root, "src/helper.ts")),
      )
      expect(resolver.resolveFileSync(entry, "./view.js").path).toBe(
        realpathSync(path.join(root, "src/view.tsx")),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("discoverWorkspaceContext auto-discovers cnModule and spans across symlinked workspace package", () => {
    const root = mkdtempSync(path.join(tmpdir(), "twmc-monorepo-"))
    try {
      const web = path.join(root, "apps/web")
      const ui = path.join(root, "packages/ui")

      mkdirSync(path.join(web, "src/routes"), { recursive: true })
      mkdirSync(path.join(web, "node_modules/@workspace"), { recursive: true })
      mkdirSync(path.join(web, "node_modules/tailwind-merge"), { recursive: true })
      mkdirSync(path.join(ui, "src/lib"), { recursive: true })
      mkdirSync(path.join(ui, "src/components"), { recursive: true })

      writeFileSync(
        path.join(web, "package.json"),
        JSON.stringify({ name: "web", dependencies: { "@workspace/ui": "workspace:*" } }),
      )
      writeFileSync(
        path.join(web, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            moduleResolution: "bundler",
            paths: { "@/*": ["./src/*"] },
          },
        }),
      )
      writeFileSync(
        path.join(ui, "package.json"),
        JSON.stringify({
          name: "@workspace/ui",
          exports: {
            "./lib/*": "./src/lib/*.ts",
            "./components/*": "./src/components/*.tsx",
          },
        }),
      )
      writeFileSync(
        path.join(web, "node_modules/tailwind-merge/package.json"),
        JSON.stringify({ name: "tailwind-merge", main: "./index.js" }),
      )
      writeFileSync(
        path.join(web, "node_modules/tailwind-merge/index.js"),
        "export const twMerge = (...xs) => xs.join(' ')\n",
      )
      symlinkSync(ui, path.join(web, "node_modules/@workspace/ui"), "dir")

      writeFileSync(
        path.join(ui, "src/lib/utils.ts"),
        `import { twMerge } from "tailwind-merge"\nexport const cn = (...inputs: string[]) => twMerge(inputs.join(" "))\n`,
      )
      writeFileSync(
        path.join(ui, "src/components/button.tsx"),
        `import { cn } from "../lib/utils"\nexport function Button() { return <button className={cn("px-2")} /> }\n`,
      )
      writeFileSync(
        path.join(web, "src/routes/index.tsx"),
        `import { Button } from "@workspace/ui/components/button"\nexport default function Home() { return <Button /> }\n`,
      )
      writeFileSync(
        path.join(web, "src/routes/index.test.tsx"),
        `import Home from "./index"\nexport const t = Home\n`,
      )
      writeFileSync(
        path.join(web, "src/unused.ts"),
        `export const unused = true\n`,
      )

      const discovery = discoverWorkspaceContext(web)
      const realWeb = realpathSync(web)
      const realUi = realpathSync(ui)

      expect(discovery.tsConfigFilePath).toBe(path.join(realWeb, "tsconfig.json"))
      expect(discovery.exportName).toBe("cn")
      expect(discovery.cnModule).toBe(path.join(realUi, "src/lib/utils.ts"))
      expect(discovery.spans).toEqual([path.join(realUi, "src")])
      expect(discovery.reachableFiles).toEqual([
        path.join(realWeb, "src/routes/index.tsx"),
        path.join(realUi, "src/components/button.tsx"),
        path.join(realUi, "src/lib/utils.ts"),
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("discoverWorkspaceContext falls back to non-test files when no entry globs match", () => {
    const root = mkdtempSync(path.join(tmpdir(), "twmc-fallback-"))
    try {
      mkdirSync(path.join(root, "lib"), { recursive: true })
      writeFileSync(
        path.join(root, "lib/cn.ts"),
        `import { twMerge } from "tailwind-merge"\nexport function cn(...xs: string[]) { return twMerge(...xs) }\n`,
      )
      writeFileSync(
        path.join(root, "lib/app.ts"),
        `import { cn } from "./cn"\nexport const cls = cn("p-2")\n`,
      )
      writeFileSync(
        path.join(root, "lib/app.spec.ts"),
        `export const spec = true\n`,
      )

      const discovery = discoverWorkspaceContext(root)
      const realRoot = realpathSync(root)
      expect(discovery.cnModule).toBe(path.join(realRoot, "lib/cn.ts"))
      expect(discovery.spans).toEqual([])
      expect(discovery.reachableFiles).toEqual([
        path.join(realRoot, "lib/app.ts"),
        path.join(realRoot, "lib/cn.ts"),
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("discoverWorkspaceContext recognizes shadcn cn re-export and createCn factory while ignoring cn/lite and lucide-icons", () => {
    const rootReexport = mkdtempSync(path.join(tmpdir(), "twmc-cn-reexport-"))
    const rootFactory = mkdtempSync(path.join(tmpdir(), "twmc-cn-factory-"))
    try {
      mkdirSync(path.join(rootReexport, "src/lib"), { recursive: true })
      writeFileSync(path.join(rootReexport, "src/lib/icons.ts"), `import { Home } from "lucide-icons"\nexport const cn = Home\n`)
      writeFileSync(path.join(rootReexport, "src/lib/lite.ts"), `import { clsx } from "cn/lite"\nexport const cn = clsx\n`)
      writeFileSync(path.join(rootReexport, "src/lib/utils.ts"), `export { cn } from "cn"\n`)
      writeFileSync(path.join(rootReexport, "src/index.ts"), `import { cn } from "./lib/utils"\nexport const a = cn("p-2")\n`)

      const d1 = discoverWorkspaceContext(rootReexport)
      expect(d1.cnModule).toBe(path.join(realpathSync(rootReexport), "src/lib/utils.ts"))

      mkdirSync(path.join(rootFactory, "src/lib"), { recursive: true })
      writeFileSync(
        path.join(rootFactory, "src/lib/utils.ts"),
        `import { createCn } from "cn/config"\nexport const cn = createCn({ extend: {} })\n`,
      )
      writeFileSync(path.join(rootFactory, "src/index.ts"), `import { cn } from "./lib/utils"\nexport const a = cn("p-2")\n`)

      const d2 = discoverWorkspaceContext(rootFactory)
      expect(d2.cnModule).toBe(path.join(realpathSync(rootFactory), "src/lib/utils.ts"))
    } finally {
      rmSync(rootReexport, { recursive: true, force: true })
      rmSync(rootFactory, { recursive: true, force: true })
    }
  })
})
