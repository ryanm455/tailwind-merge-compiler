import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"

const repoRoot = path.resolve(import.meta.dir, "..")
const distDir = path.join(repoRoot, "dist")
const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

const externals = [
  ...new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
    "vite",
  ]),
].map((name) => `--external=${name}`)

type Target = {
  entry: string
  outfile: string
  format: "esm" | "cjs"
  executable?: boolean
}

const targets: Target[] = [
  { entry: "src/index.ts", outfile: "dist/index.js", format: "esm" },
  { entry: "src/integrations/vite.ts", outfile: "dist/vite.js", format: "esm" },
  { entry: "src/integrations/next.ts", outfile: "dist/next.js", format: "esm" },
  { entry: "src/cli.ts", outfile: "dist/cli.js", format: "esm", executable: true },
  { entry: "src/integrations/next/loader.ts", outfile: "dist/next/loader.cjs", format: "cjs" },
]

function run(cmd: string, args: string[], label: string): void {
  const res = spawnSync(cmd, args, { cwd: repoRoot, stdio: "inherit" })
  if (res.status !== 0) {
    throw new Error(`${label} failed (exit ${res.status})`)
  }
}

function build(): void {
  rmSync(distDir, { recursive: true, force: true })
  mkdirSync(path.join(distDir, "next"), { recursive: true })

  for (const t of targets) {
    const outAbs = path.join(repoRoot, t.outfile)
    run(
      process.execPath,
      [
        "build",
        path.join(repoRoot, t.entry),
        "--outfile",
        outAbs,
        `--format=${t.format}`,
        "--target=node",
        ...externals,
      ],
      `bun build ${t.entry}`,
    )

    if (t.executable) {
      let code = readFileSync(outAbs, "utf8")
      if (code.startsWith("#!")) {
        code = code.replace(/^#![^\n]*\n/, "#!/usr/bin/env node\n")
      } else {
        code = `#!/usr/bin/env node\n${code}`
      }
      writeFileSync(outAbs, code, "utf8")
      chmodSync(outAbs, 0o755)
    }
  }

  // Emit TypeScript declarations into dist/
  run(
    process.execPath,
    [path.join(repoRoot, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"],
    "tsc declarations",
  )

  // Re-export shims matching package.json subpath exports
  writeFileSync(path.join(distDir, "vite.d.ts"), `export * from "./integrations/vite"\n`, "utf8")
  writeFileSync(path.join(distDir, "next.d.ts"), `export * from "./integrations/next"\n`, "utf8")
  writeFileSync(
    path.join(distDir, "next", "loader.d.ts"),
    `export { default } from "../integrations/next/loader"\nexport * from "../integrations/next/loader"\n`,
    "utf8",
  )

  console.log("Built dist/ artifacts:")
  for (const t of targets) {
    const size = statSync(path.join(repoRoot, t.outfile)).size
    console.log(`  ${t.outfile.padEnd(24)} ${(size / 1024).toFixed(1)} KB`)
  }
}

build()
