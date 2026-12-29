import { describe, expect, test } from "bun:test"
import { diffClasses, tokenize } from "../../src/divergence/values"
import { cn } from "../../playground/src/lib/utils"

describe("diffClasses", () => {
  test("reports the winning class, not an empty list", () => {
    const { dropped, winners } = diffClasses("p-4 p-8", "p-8", cn)
    expect(dropped).toEqual(["p-4"])
    expect(winners).toEqual(["p-8"])
  })

  test("the winner is the surviving class in the same conflict group", () => {
    const { dropped, winners } = diffClasses("rounded-md rounded-lg p-4", "rounded-lg p-4", cn)
    expect(dropped).toEqual(["rounded-md"])
    expect(winners).toEqual(["rounded-lg"])
  })

  test("two independent collisions produce two paired (dropped, winner) entries", () => {
    const { dropped, winners } = diffClasses("p-4 rounded-md p-8 rounded-lg", "p-8 rounded-lg", cn)
    expect(dropped).toEqual(["p-4", "rounded-md"])
    expect(winners).toEqual(["p-8", "rounded-lg"])
  })

  test("no collision means nothing is dropped", () => {
    const { dropped, winners } = diffClasses("px-4 py-2", "px-4 py-2", cn)
    expect(dropped).toEqual([])
    expect(winners).toEqual([])
  })

  test("classes in different groups never displace each other", () => {
    const { dropped, _winners } = diffClasses("p-4 rounded-lg", "p-4 rounded-lg", cn)
    expect(dropped).toEqual([])
  })

  test("tokenize splits and filters empties", () => {
    expect(tokenize("  p-4   p-8  ")).toEqual(["p-4", "p-8"])
  })
})