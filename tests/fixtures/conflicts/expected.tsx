import { cn } from "@/lib/utils"

export const size = "size-7"
export const surface = "rounded-2xl border-2"

export function merge(props: { className?: string }) {
  return cn("base", props.className)
}