import type { SourceFile } from "ts-morph"

import { MERGE_EXPORT_NAMES } from "./packages"

export const MERGE_FN_NAMES = MERGE_EXPORT_NAMES

/**
 * Local bindings for merge-function imports in this file.
 *
 * We only recognise imports whose exported name is `cn` or `twMerge`, so a
 * file-local `function cn()` is not mistaken for a merge call.
 */
export function importedMergeNames(sourceFile: SourceFile): Set<string> {
  const names = new Set<string>()
  for (const imp of sourceFile.getImportDeclarations()) {
    for (const named of imp.getNamedImports()) {
      if (MERGE_FN_NAMES.has(named.getName())) {
        names.add(named.getAliasNode()?.getText() ?? named.getName())
      }
    }
    const defaultImport = imp.getDefaultImport()
    if (defaultImport && MERGE_FN_NAMES.has(defaultImport.getText())) {
      names.add(defaultImport.getText())
    }
  }
  return names
}
