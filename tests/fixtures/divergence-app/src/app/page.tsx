import { Shared } from "../components/Shared"
import { Dynamic } from "../components/Dynamic"
import { getColor } from "../lib/theme"

export default function Page() {
  return (
    <>
      <Shared className="p-8" />
      <Dynamic tone={getColor()} />
    </>
  )
}