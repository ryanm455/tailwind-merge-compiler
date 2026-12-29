/** A statically-known primitive cn() argument — safe to feed the real cn. */
export type StaticArg = string | number | boolean

export type MergeCall = {
  file: string
  line: number
  start: number
  end: number
  staticArgs: StaticArg[] | null
  /** Why the call was retained, when staticArgs is null. Advisory only. */
  dynamicReason?: string
}

/** Advisory: a className built outside cn() that could not be folded. */
export type AdviceItem = {
  file: string
  line: number
  message: string
}

export type FileReport = {
  file: string
  calls: MergeCall[]
  allFolded: boolean
  advice: AdviceItem[]
}
