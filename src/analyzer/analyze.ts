import { Node, SyntaxKind, type CallExpression, type SourceFile } from "ts-morph"
import { importedMergeNames } from "./calls"
import { asStatic } from "./classify"
import type { AdviceItem, FileReport, MergeCall, StaticArg } from "./ir"

const MERGE_OR_CLASS_RE =
  /\b(?:cn|twMerge|className)\b|class=|tailwind-merge|["']cn(?:\/(?:config|engine))?["']/

/**
 * Phase 1 — locate merge calls and classify each as all-static or dynamic.
 * Folds only what `asStatic` can prove; dynamic calls get an advisory reason.
 */
export function analyzeFile(sourceFile: SourceFile): FileReport {
  const file = sourceFile.getFilePath()
  const text = sourceFile.getFullText()
  if (!MERGE_OR_CLASS_RE.test(text)) {
    return { file, calls: [], allFolded: false, advice: [] }
  }

  const calls: MergeCall[] = []
  const localMerges = importedMergeNames(sourceFile)
  if (localMerges.size > 0) {
    for (const call of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression()
      if (Node.isIdentifier(callee) && localMerges.has(callee.getText())) {
        calls.push(classifyCall(call, file))
      }
    }
  }
  return {
    file,
    calls,
    allFolded: calls.length > 0 && calls.every((c) => c.staticArgs !== null),
    advice: text.includes("className") ? adviseBypassedClassNames(sourceFile, localMerges) : [],
  }
}

function classifyCall(call: CallExpression, file: string): MergeCall {
  const values: StaticArg[] = []
  let dynamic = false
  for (const arg of call.getArguments()) {
    const value = asStatic(arg)
    if (value === null) {
      dynamic = true
      continue
    }
    values.push(value)
  }
  return {
    file,
    line: call.getStartLineNumber(),
    start: call.getStart(),
    end: call.getEnd(),
    staticArgs: dynamic ? null : values,
    dynamicReason: dynamic ? "argument cannot be folded statically" : undefined,
  }
}

/**
 * Advisory only — flags dynamic `className` expressions built outside `cn()`.
 */
function adviseBypassedClassNames(sf: SourceFile, merges: ReadonlySet<string>): AdviceItem[] {
  const advice: AdviceItem[] = []
  const file = sf.getFilePath()
  for (const attr of sf.getDescendantsOfKind(SyntaxKind.JsxAttribute)) {
    if (attr.getNameNode().getText() !== "className") continue
    const init = attr.getInitializer()
    const expr = init && Node.isJsxExpression(init) ? init.getExpression() : undefined
    if (!expr || asStatic(expr) !== null || isMergeCall(expr, merges)) continue
    advice.push({
      file,
      line: attr.getStartLineNumber(),
      message: "dynamic className built outside cn() — route it through cn() so tailwind-merge can resolve conflicts",
    })
  }
  return advice
}

function isMergeCall(expr: import("ts-morph").Node, merges: ReadonlySet<string>): boolean {
  if (!Node.isCallExpression(expr)) return false
  const callee = expr.getExpression()
  return Node.isIdentifier(callee) && merges.has(callee.getText())
}

/** Analyse every source file in a tsconfig-loaded project. */
export function analyzeProject(
  project: import("ts-morph").Project,
  options: { excludeFiles?: ReadonlySet<string>; includeFiles?: ReadonlySet<string> } = {},
): FileReport[] {
  return project
    .getSourceFiles()
    .filter((sf) => {
      const p = sf.getFilePath()
      return (!options.includeFiles || options.includeFiles.has(p)) && !options.excludeFiles?.has(p)
    })
    .map(analyzeFile)
}
