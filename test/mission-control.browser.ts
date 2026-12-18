import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { chromium } from "playwright"
import { resolve } from "node:path"
import { strict as assert } from "node:assert"
import { controlClient } from "../packages/rpc/client.ts"
import { services } from "../packages/domain/index.ts"
const mf = new Miniflare(
  convertV4MiniflareOptions({
    name: "gateway",
    modules: true,
    scriptPath: resolve("dist/worker/index.js"),
    assets: { routerConfig: { has_user_worker: true }, directory: resolve("dist/web") },
    compatibilityDate: "2026-10-01",
    compatibilityFlags: ["nodejs_compat"],
    bindings: { TENANT_ID: "formlab", OPERATOR_TOKEN: "test-operator", WEBHOOK_SECRET: "test-agent" },
    durableObjects: {
      BOOKING: { className: "Booking", useSQLite: true },
      CRM: { className: "MockCRM", useSQLite: true },
    },
  }),
)
const browser = await chromium.launch({ executablePath: process.env.CHROME })
try {
  const base = (await mf.ready).origin

  const page = await browser.newPage({ viewport: { width: 1376, height: 1100 }, deviceScaleFactor: 2 })
  page.setDefaultTimeout(5000)
  const errors: string[] = []
  page.on("pageerror", (e) => errors.push(e.message))
  await page.goto(base)
  await page.getByLabel("Operator token").fill("test-operator")
  await page.getByRole("button", { name: "Unlock" }).click()
  await page.getByText("Live", { exact: true }).waitFor()
  await page.getByRole("button", { name: "New booking" }).click()
  await page.getByRole("button", { name: "Send booking" }).click()
  await page.locator("tbody tr").first().waitFor()
  const rpc = controlClient(base + "/rpc", "test-operator")
  const submit = (i: number, key: string) =>
    rpc((c) =>
      c.Submit({
        key,
        body: {
          serviceSlug: services[i]!.slug,
          customer: { name: "Test Client", email: "test@example.com" },
          preferredTime: "Tomorrow morning",
        },
      }),
    )
  for (let i = 0; i < 9; i++) await submit(i % 5, "past" + i)
  await submit(1, "past1")
  await rpc((c) => c.Configure({ crashAfterAccept: true }))
  await submit(3, "lost")
  await rpc((c) => c.Reconcile({ key: "lost" }))
  await rpc((c) => c.Configure({ crashAfterAccept: true }))
  await submit(4, "waiting")
  await rpc((c) => c.Configure({ transient: 1 }))
  await submit(2, "retry")
  await rpc((c) => c.Configure({ latencyMs: 8500 }))
  const jobs = Promise.all(services.map((_, i) => submit(i, "live" + i)))
  await page.waitForFunction(() => document.querySelectorAll("[data-beam]").length === 5)
  await page.waitForTimeout(380)
  const check = () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll("[data-beam]"), (g) => ({
        d: [...g.querySelectorAll("path")].map((p) => p.getAttribute("d")),
        x: +g.querySelector("[data-particle]")!.getAttribute("cx")!,
        y: +g.querySelector("[data-particle]")!.getAttribute("cy")!,
      })),
    )
  const t = Date.now(),
    a = await check()
  if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT })
  const samples = await page.evaluate(() => {
    const group = document.querySelector("[data-beam]")!
    const paths = [...group.querySelectorAll("path")]
    const width = group.closest("svg")!.getBoundingClientRect().width
    function heights(fraction: number) {
      return paths.map((path) => {
        let lo = 0,
          hi = path.getTotalLength()
        for (let n = 0; n < 20; n++) {
          const mid = (lo + hi) / 2
          if (path.getPointAtLength(mid).x < width * fraction) lo = mid
          else hi = mid
        }
        return path.getPointAtLength(lo).y
      })
    }
    return { left: heights(0.32), mid: heights(0.5), right: heights(0.68) }
  })
  const spread = (points: number[]) => Math.max(...points) - Math.min(...points)
  assert.ok(spread(samples.mid) < 0.05)
  for (const side of [samples.left, samples.right]) {
    assert.ok(Math.abs(spread(side) - 25) < 0.4)
    for (let i = 1; i < side.length; i++) assert.ok(Math.abs(side[i]! - side[i - 1]!) > 3)
  }
  assert.ok((samples.left[8]! - samples.left[0]!) * (samples.right[8]! - samples.right[0]!) < 0)
  await page.waitForTimeout(1000)
  const moving = await check()
  assert.ok(moving.every((r, i) => Math.abs(r.x - a[i]!.x) > 30))
  await page.waitForTimeout(4800 - (Date.now() - t))
  const b = await check()
  assert.deepEqual(
    a.map((r) => r.d),
    b.map((r) => r.d),
  )
  for (let i = 0; i < 5; i++) {
    assert.equal(a[i]!.d.length, 9)
    assert.ok(Math.hypot(a[i]!.x - b[i]!.x, a[i]!.y - b[i]!.y) < 6)
  }
  console.log(
    "cycle ok",
    a.map((x) => x.x),
  )
  await jobs
  await page.waitForFunction(() => !document.querySelector("[data-beam]"))
  await page.reload()
  await page.getByText("Live", { exact: true }).waitFor()
  await page.locator("tbody tr").first().click()
  await page.getByRole("button", { name: "Replay", exact: true }).click()
  await page.locator("tbody tr").first().getByText("Replayed").waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
  console.log("Mission Control passed desktop, mobile, motion, and replay checks")
} finally {
  await browser.close()
  await mf.dispose()
}
