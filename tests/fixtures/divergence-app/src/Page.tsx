import { Badge, Tag } from "./components/Badge"

export function Page() {
  return (
    <>
      <Badge className="p-8" />
      <Badge className="rounded-lg" />
      <Badge className="p-8 rounded-lg" />
      <Tag className="rounded-lg" />
      <Tag color="blue" className="p-8 bg-blue-500" />
    </>
  )
}