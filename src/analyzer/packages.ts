export const MERGE_FACTORY_NAMES = new Set([
  "extendTailwindMerge",
  "createTailwindMerge",
  "createCn",
  "createTwMerge",
])

export const MERGE_EXPORT_NAMES = new Set(["cn", "twMerge"])

/**
 * Return true when `spec` is a merge package specifier:
 * `"tailwind-merge"`, `"tailwind-merge/*"`, `"cn"`, `"cn/config"`, or `"cn/engine"`.
 *
 * Intentionally excludes `"cn/lite"` (clsx-only) and unrelated packages whose
 * name happens to contain `"cn"`.
 */
export function isMergePackage(spec: string): boolean {
  return (
    spec === "tailwind-merge" ||
    spec.startsWith("tailwind-merge/") ||
    spec === "cn" ||
    spec === "cn/config" ||
    spec === "cn/engine"
  )
}

/**
 * Return true when `spec` is a clsx-only helper package:
 * `"clsx"`, `"clsx/lite"`, or `"cn/lite"`.
 */
export function isClsxPackage(spec: string): boolean {
  return spec === "clsx" || spec === "clsx/lite" || spec === "cn/lite"
}
