import { cn } from "@/lib/utils"

export const bar = cn("size-9", "size-7")
export const foo = cn("text-red-500", "text-blue-500")

export function ConflictLabel({ className }: { className?: string }) {
  return <span className={cn("text-sm", className)} />
}