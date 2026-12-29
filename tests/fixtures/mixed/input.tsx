import { cn } from "@/lib/utils"

export function merge(props: { className?: string; active?: boolean }) {
  return cn("base-class", props.className, props.active && "active")
}