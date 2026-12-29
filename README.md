# Tailwind Merge Compiler

**Bundle-size conscious and don't want to ship or run `tailwind-merge` at runtime?**

Compiles `cn()` and `twMerge()` calls at build time using **your project's real merge function** (`tailwind-merge`, `extendTailwindMerge`, or `shadcn-ui/cn`). Provable calls fold to strings, ternaries, or `clsx()`; remaining dynamic calls get a tiny, validated app-specific resolver — or **0 bytes** when everything folds.

```tsx
// Before
import { cn } from "@/lib/utils"

const badge = cn("inline-flex px-2", "px-4")
const tab = cn("py-2 text-sm", active && "py-4")
const card = cn("rounded-lg border", className)
const row = cn("rounded px-2 py-1", "px-4", dynamicClass)
```

```tsx
// After
import { clsx } from "clsx"

const badge = "inline-flex px-4"
const tab = active ? "text-sm py-4" : "py-2 text-sm"
const card = clsx("rounded-lg border", className)
const row = cn("rounded py-1 px-4", dynamicClass)
```

Dead `cn` imports are elided automatically. Supports any JS/TS framework for folding/resolver trimming and JSX frameworks (`React`, `Preact`, `SolidJS`, `Qwik` — `className` & `class`) for cross-component analysis.

## Install

```sh
npm install -D tailwind-merge-compiler
# or
bun add -d tailwind-merge-compiler
```

## Setup with a Coding Agent

````text
Integrate `tailwind-merge-compiler` in this project:
1. Run `npx tailwind-merge-compiler analyze` to inspect foldable vs. kept `cn()` sites, conflicts, and the auto-discovered `cn` module.
2. Snapshot a baseline production build (client/server bundle sizes and prerendered HTML if any).
3. Install `tailwind-merge-compiler` as a devDependency and wire zero-config: `tailwindMergeCompiler()` (`tailwind-merge-compiler/vite`) first in `vite.config.*`, or `withTailwindMergeCompiler(nextConfig)` (`tailwind-merge-compiler/next`). Pass `cnModule`/`exportName`/`spans` only if discovery fails.
4. Rebuild and verify `tailwind-merge` (or `shadcn-ui/cn`) is replaced, tests/typecheck/lint pass, prerendered `class` attrs have 0 diffs, and report the before/after raw + gzip delta.
````

## Integrations

### Vite

```ts
import { defineConfig } from "vite"
import { tailwindMergeCompiler } from "tailwind-merge-compiler/vite"

export default defineConfig({
  plugins: [tailwindMergeCompiler()],
})
```

### Next.js (Turbopack)

```ts
import type { NextConfig } from "next"
import { withTailwindMergeCompiler } from "tailwind-merge-compiler/next"

const nextConfig: NextConfig = {}

export default withTailwindMergeCompiler(nextConfig)
```

### Plugin Options

Zero-config by default — auto-discovers your `cn` module and workspace packages. All options are optional:

| Option | Default | Description |
| --- | --- | --- |
| `cnModule` | auto | Path to module exporting your merge helper |
| `exportName` | `"cn"` | Named merge export to compile |
| `spans` | auto | Extra workspace source dirs (monorepos) |
| `wholeProgram` | `true` in prod, `false` in dev | Cross-component analysis + trimmed resolver |
| `replaceCnModule` | `true` | Replace `twMerge` / `shadcn-ui/cn` with validated resolver |
| `pruneSingletons` | `true` | Drop isolated singleton conflict groups |
| `cache` / `cacheDir` | `true` / `node_modules/.cache/...` | Disk-cache learned conflict groups |
| `tsConfigFilePath` | `"tsconfig.json"` | Path to project tsconfig |

## CLI

Runs on Node.js 20+ or Bun (`tailwind-merge-compiler`, `tw-optimize`, `tw-optimise`):

| Command | Purpose |
| --- | --- |
| `npx tailwind-merge-compiler analyze` | Whole-program report of foldable vs. kept `cn()` calls, conflicts & route maps (optional `--out report.json`) |
| `npx tailwind-merge-compiler build --out dist/optimised` | Emit compiled source + trimmed resolver to `--out` |

Common flags: `--root <dir>` (default `.`), `--cn-module <file>`, `--export-name <n>`, `--span <path>`, `--routes`, `--prune-singletons`, `--no-cache`, `--list`, `--verbose`, `--out <path>`. Run `--help` for all options.

## Programmatic API

```ts
import { createCompiler, transform } from "tailwind-merge-compiler"
import { cn } from "./src/lib/utils"

const { code, map, report } = transform(source, id, cn, { tsConfigFilePath: "./tsconfig.json" })
// Reuse across files: createCompiler(options).transform(source, id, cn)
```

## Benchmark

Zero-config production build on a 580+ file Vite + React monorepo app:

| Metric | Before | After | Delta |
| --- | --- | --- | --- |
| `tailwind-merge` in bundles | present | **0 occurrences** | **eliminated** |
| Server `utils` chunk | 89.8 KB / 16.6 KB gz | **8.21 KB / 3.49 KB gz** | **−90.9% raw / −79.0% gz** |
| Total JS | baseline | smaller | **Client −15.7 KB raw (−5.50 KB gz)**<br>**Server −77.9 KB raw (−13.3 KB gz)** |
| SSR & prerendered HTML parity (21 routes) | baseline | **1,478 / 1,478 `class` attrs identical** | **0 diffs** |

## Safety & Caveats

- **Never guesses:** poisoned components (unknown spreads, dynamic components, unresolved callers) keep `cn()` at runtime.
- **Validated replacement:** generated resolver is verified against every observed conflict from your real `cn()`; any mismatch aborts replacement and leaves `tailwind-merge` intact.
- **Closed-world resolver:** dynamically synthesized utility classes (e.g. external CMS/user strings never in source) or custom `orderSensitiveModifiers` aren't known at build time — set `replaceCnModule: false` if needed.

## License

[MIT](./LICENSE) © 2026 Ryan M
