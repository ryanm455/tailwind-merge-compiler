import path from "node:path"
import { describe, expect, test } from "bun:test"
import { analyzeDivergences, DEFAULT_ROUTE_GLOBS } from "../../src/divergence"

const root = path.join(import.meta.dir, "../fixtures/divergence-app")
const cnModule = path.join(root, "src/lib/utils.ts")

async function withRoutes(glob: string[] = ["**/app/**/page.{ts,tsx}"]) {
  return analyzeDivergences({ root, cnModule, routeGlobs: glob })
}

describe("component-stack graph (measurement-only)", () => {
  test("DEFAULT_ROUTE_GLOBS finds the route pages", () => {
    expect(DEFAULT_ROUTE_GLOBS).toContain("**/app/**/page.{ts,tsx}")
  })

  test("route-rooted walk classifies calls static / dynamic / unused", async () => {
    const { status, totalCalls } = await withRoutes()
    expect(totalCalls).toBe(5)
    expect(status.static).toBe(1)
    expect(status.dynamic).toBe(1)
    expect(status.unused).toBe(3)
  })

  test("unreachable components contribute only unused calls", async () => {
    const { status, report } = await withRoutes()
    expect(status.unused).toBe(3)
    expect(report.divergences.some((d) => d.at === "Badge" || d.at === "Tag")).toBe(false)
  })

  test("per-route class maps fold each route's own shared component", async () => {
    const { routes } = await withRoutes()
    expect(routes.length).toBe(2)
    const home = routes.find((r) => r.route === "Page")
    const settings = routes.find((r) => r.route === "SettingsPage")

    const homeShared = home?.components.find((c) => c.component === "Shared")
    expect(homeShared?.merged.join(" ")).toContain("p-8")
    expect(homeShared?.merged.join(" ")).toContain("rounded-md")

    const settingsShared = settings?.components.find((c) => c.component === "Shared")
    expect(settingsShared?.merged.join(" ")).toContain("rounded-lg")
    expect(settingsShared?.merged.join(" ")).toContain("p-4")
  })

  test("dynamic call sites appear only in the route that reaches them", async () => {
    const { routes } = await withRoutes()
    const home = routes.find((r) => r.route === "Page")
    const settings = routes.find((r) => r.route === "SettingsPage")
    const homeDynamic = home?.components.find((c) => c.component === "Dynamic")
    expect(homeDynamic?.dynamicCalls).toBeGreaterThanOrEqual(1)
    expect(homeDynamic?.merged).toEqual([])
    expect(settings?.components.some((c) => c.component === "Dynamic")).toBe(false)
  })

  test("all-roots default behaviour keeps roots = every component", async () => {
    const { status, routes } = await analyzeDivergences({ root, cnModule })
    expect(routes).toEqual([])
    expect(status.unused).toBe(0)
    expect(status.static + status.dynamic).toBe(5)
  })
})