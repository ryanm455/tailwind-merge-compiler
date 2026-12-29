import { cn } from "../lib/utils"

export const Shared = ({ className }: { className?: string }) => (
  <div className={cn("p-4 rounded-md", className)} />
)
