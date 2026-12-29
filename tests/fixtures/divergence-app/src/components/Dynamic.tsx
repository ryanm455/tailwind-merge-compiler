import { cn } from "../lib/utils"

export const Dynamic = ({ tone }: { tone?: string }) => (
  <div className={cn("p-4", tone)} />
)
