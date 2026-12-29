import { Project, type SourceFile } from "ts-morph"
import type { CnFn } from "./config/loadCn"
import { analyzeFile } from "./analyzer/analyze"
import type { FileReport } from "./analyzer/ir"
import { foldCalls, compiledRanges } from "./transform/fold"
import { elideImports, ensureClsxImport, directiveInsertOffset } from "./transform/elide"
import type { CompilePlan } from "./transform/plan"

export { tailwindMergeCompiler, type TailwindMergeCompilerPluginOptions } from "./integrations/vite"
export {
  withTailwindMergeCompiler,
  type NextConfigLike,
  type NextConfigWithTailwindMergeCompiler,
  type TailwindMergeCompilerNextOptions,
} from "./integrations/next"

export type TransformOptions = {
  tsConfigFilePath?: string
}

export type TransformResult = {
  code: string
  map: ReturnType<import("magic-string").MagicString["generateMap"]>
  report: FileReport
  importsElided: boolean
}

export type Compiler = {
  readonly project: Project
  transform(source: string, filePath: string, cn: CnFn, plans?: ReadonlyMap<number, CompilePlan>): TransformResult
  transformSourceFile(source: string, sourceFile: SourceFile, cn: CnFn, plans?: ReadonlyMap<number, CompilePlan>): TransformResult
}

/**
 * Create a reusable compiler for integration hooks that transform many files.
 * The project retains TypeScript's program and module-resolution state across
 * calls; each call still replaces the supplied file's current source text.
 */
export function createCompiler(options: TransformOptions = {}): Compiler {
  const project = new Project({ tsConfigFilePath: options.tsConfigFilePath })
  return {
    project,
    transform(source, filePath, cn, plans) {
      const sourceFile = project.createSourceFile(filePath, source, { overwrite: true })
      return applyReport(source, sourceFile, analyzeFile(sourceFile), cn, plans)
    },
    transformSourceFile(source, sourceFile, cn, plans) {
      return applyReport(source, sourceFile, analyzeFile(sourceFile), cn, plans)
    },
  }
}

/**
 * Framework-agnostic transform: `transform(source, filePath, cn)` ->
 * `{ code, map }`. For many files, prefer one `createCompiler()` instance.
 */
export function transform(
  source: string,
  filePath: string,
  cn: CnFn,
  options: TransformOptions = {},
): TransformResult {
  return createCompiler(options).transform(source, filePath, cn)
}

/** Transform a source file already present in a tsconfig-loaded project. */
export function transformSourceFile(
  source: string,
  sourceFile: SourceFile,
  cn: CnFn,
  plans?: ReadonlyMap<number, CompilePlan>,
): TransformResult {
  return applyReport(source, sourceFile, analyzeFile(sourceFile), cn, plans)
}

export function applyReport(
  source: string,
  sourceFile: SourceFile,
  report: FileReport,
  cn: CnFn,
  plans?: ReadonlyMap<number, CompilePlan>,
): TransformResult {
  const { s, prepend } = foldCalls(source, report.calls, cn, plans)
  if (prepend) {
    // "use client"/"use server" directives must stay first; prepend after them.
    const insertAt = directiveInsertOffset(sourceFile)
    s.appendLeft(insertAt, insertAt > 0 ? `\n${prepend}` : prepend)
  }
  const hasJoinPlan = plans !== undefined && [...plans.values()].some((p) => p.type === "join")
  if (hasJoinPlan) {
    ensureClsxImport(s, sourceFile)
  }
  const compiledRangesSet = compiledRanges(report.calls, plans)
  const allCompiled =
    report.calls.length > 0 &&
    report.calls.every((c) => c.staticArgs !== null || (plans?.get(c.start)?.type ?? "keep") !== "keep")
  const importsElided = allCompiled && elideImports(s, source, sourceFile, report.calls, compiledRangesSet)
  return {
    code: s.toString(),
    map: s.generateMap({ hires: true, source: report.file }),
    report,
    importsElided,
  }
}
