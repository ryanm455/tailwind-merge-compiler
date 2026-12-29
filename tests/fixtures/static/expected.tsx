import { cn } from "@/lib/utils"

export const combo = "px-6"

export function withProps({ className }: { className?: string }) {
  return cn("px-4 py-2", className)
}