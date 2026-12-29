import { cn } from "@/lib/utils"
import type { ReactNode } from "react"

export const pillBase = cn("inline-flex items-center", "inline-block")

export function Pill({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <span className={cn("rounded-full border bg-accent px-3 py-1", className)}>{children}</span>
  )
}