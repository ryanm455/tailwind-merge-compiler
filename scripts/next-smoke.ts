import { spawnSync } from "node:child_process"
import { copyFileSync, readdirSync, readFileSync, existsSync, symlinkSync, mkdirSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"

/**
 * Real Next.js smoke test. Settles the two questions unit tests cannot:
 *  1. does Turbopack invoke a custom webpack loader on .tsx files that have
 *     built-in handlers?
 *  2. does the rule's `condition: { not: "foreign" }` still cover workspace
 *     packages (e.g. `@workspace/btn` in packages/btn) that are reached from
 *     apps/web through a node_modules symlink — the monorepo case?
 *
 * It builds the loader to CJS, wires it into a minimal Next 16 app via
 * withTailwindMergeCompiler, runs `next build`, then asserts the losing class
 * from each foldable cn() call is nowhere in the built output:
 *   - "size-9" comes from a cn() in app/page.tsx (app file)
 *   - "px-9"   comes from a cn() in packages/btn (workspace package file)
 *
 * Run with: bun run test:next
 */

const repoRoot = path.resolve(import.meta.dir, "..")
const fixtureDir = path.join(repoRoot, "tests", "fixtures", "next-app")
const distLoader = path.join(repoRoot, "dist", "next", "loader.cjs")
const loaderDir = path.join(fixtureDir, ".twmc")
const loaderOut = path.join(loaderDir, "loader.cjs")
const nextBin = path.join(repoRoot, "node_modules", "next", "dist", "bin", "next")
const require = createRequire(import.meta.url)

function buildLoader(): void {
  const res = spawnSync(process.execPath, ["run", "build:lib"], { cwd: repoRoot, stdio: "inherit" })
  if (res.status !== 0) throw new Error("bun run build:lib failed")
  mkdirSync(loaderDir, { recursive: true })
  copyFileSync(distLoader, loaderOut)
}

function assertLoaderIsFunction(): void {
  const mod = require(loaderOut)
  const fn = typeof mod === "function" ? mod : mod.default
  if (typeof fn !== "function") {
    throw new Error(`built loader exports ${typeof mod}, not a function — loader-runner interop broken`)
  }
}

function ensureWorkspaceLink(): void {
  const linkDir = path.join(fixtureDir, "node_modules", "@workspace")
  const link = path.join(linkDir, "btn")
  if (!existsSync(link)) {
    mkdirSync(linkDir, { recursive: true })
    symlinkSync(path.join("..", "..", "packages", "btn"), link)
  }
}

function runNextBuild(): void {
  const res = spawnSync(process.execPath, [nextBin, "build"], { cwd: fixtureDir, stdio: "inherit" })
  if (res.status !== 0) throw new Error(`next build failed (exit ${res.status})`)
}

function collectJsFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) collectJsFiles(p, out)
    else if (entry.name.endsWith(".js")) out.push(p)
  }
}

function assertFolded(): void {
  const nextDir = path.join(fixtureDir, ".next")
  if (!existsSync(nextDir)) throw new Error(".next output missing")
  const jsFiles: string[] = []
  collectJsFiles(nextDir, jsFiles)
  const leaked = jsFiles.filter((f) => {
    const content = readFileSync(f, "utf8")
    return content.includes("size-9") || content.includes("px-9")
  })
  if (leaked.length > 0) {
    throw new Error(
      `losing classes still present in built output — loader did not run on those files:\n${leaked.join("\n")}`,
    )
  }
}

buildLoader()
assertLoaderIsFunction()
ensureWorkspaceLink()
runNextBuild()
assertFolded()
console.log(
  "\nPASS — Turbopack ran the custom loader on .tsx app files AND on the symlinked workspace package (packages/btn via @workspace/btn); not: \"foreign\" includes monorepo packages.",
)