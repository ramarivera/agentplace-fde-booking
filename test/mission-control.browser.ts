import { verifyRosettes, verifyGeometry, verifyUnlock, verifyIdle } from "./control-interactions.ts"
import { Miniflare } from "miniflare"
import { workers } from "./workers.ts"
import { chromium } from "playwright"
import { strict as assert } from "node:assert"
import { controlClient } from "../packages/rpc/client.ts"
import { services } from "../packages/domain/index.ts"
const mf = new Miniflare(
  workers({ TENANT_ID: "formlab", OPERATOR_TOKEN: "test-operator", WEBHOOK_SECRET: "test-agent" }),
)
const browser = await chromium.launch({ executablePath: process.env.CHROME })
try {
  const base = (await mf.ready).origin

  const page = await browser.newPage({ viewport: { width: 1376, height: 1100 }, deviceScaleFactor: 2 })
  page.setDefaultTimeout(5000)
  const errors: string[] = []
  page.on("pageerror", (e) => errors.push(e.message))
  await page.goto(base)
  const icon = await page
    .locator('link[rel="icon"][type="image/svg+xml"]')
    .evaluate((link) => (link as HTMLLinkElement).href)
  const favicon = await page.request.get(icon)
  assert.equal(favicon.status(), 200)
  assert.match(favicon.headers()["content-type"] ?? "", /^image\/svg\+xml/)
  const mark = await page.locator(".brand path").getAttribute("d")
  assert.ok(mark && (await favicon.text()).includes(`d="${mark}"`))
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    const pixels = await page.evaluate(async (url) => {
      const image = new Image()
      image.src = url
      await image.decode()
      const canvas = document.createElement("canvas")
      canvas.width = canvas.height = 16
      const ctx = canvas.getContext("2d")!
      ctx.drawImage(image, 0, 0, 16, 16)
      // Sample all three bars and the transparent gap at tab size.
      return [
        [9, 3],
        [8, 7],
        [3, 11],
        [11, 11],
      ].map(([x, y]) => Array.from(ctx.getImageData(x!, y!, 1, 1).data))
    }, icon)
    assert.ok(
      pixels
        .slice(0, 3)
        .every(([red, , , alpha]) => alpha === 255 && (scheme === "dark" ? red! > 220 : red! < 50)),
    )
    assert.equal(pixels[3]![3], 0)
  }
  await verifyUnlock(page)
  await page.getByRole("button", { name: "New booking" }).click()
  await page.getByRole("button", { name: "Send booking" }).click()
  await page.locator("tbody tr").first().getByText("Succeeded").waitFor()
  await verifyRosettes(page)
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
  await verifyIdle(page)
  await verifyGeometry(page)
  await page.reload()
  await page.getByText("Live", { exact: true }).waitFor()
  await page.locator("tbody tr").first().click()
  await page.getByRole("button", { name: "Replay", exact: true }).click()
  await page.locator("tbody tr").first().getByText("Replayed").waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await verifyGeometry(page)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
  console.log("Mission Control passed desktop, mobile, rosette, beam motion, and replay checks")
} finally {
  await browser.close()
  await mf.dispose()
}
