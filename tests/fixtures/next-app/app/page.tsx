import { Button } from "@workspace/btn"
import { cn } from "../src/lib/utils"

export default function Page() {
  return (
    <div>
      <div className={cn("size-9", "size-7")}>page</div>
      <Button />
    </div>
  )
}