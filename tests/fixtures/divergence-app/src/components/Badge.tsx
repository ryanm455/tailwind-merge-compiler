import { cva } from "class-variance-authority"
import { cn } from "../lib/utils"

export const Badge = ({ className }: { className?: string }) => (
  <span className={cn("p-4 rounded-md", className)} />
)

const badgeVariants = cva("inline-flex items-center", {
  variants: {
    color: { red: "bg-red-500", blue: "bg-blue-500" },
  },
  defaultVariants: { color: "red" },
})

export const Tag = ({ color, className }: { color?: "red" | "blue"; className?: string }) => (
  <span className={cn(badgeVariants({ color }), className)} />
)