import { cn } from "@/lib/utils"

export const size = cn("size-9", "size-7")
export const surface = cn("rounded-lg border", "rounded-2xl border-2")

export function merge(props: { className?: string }) {
  return cn("base", props.className)
}