import { verifyServiceIcons, verifyGeometry, verifyUnlock, verifyIdle } from "./control-interactions.ts"
import { Miniflare } from "miniflare"
import { workers } from "./workers.ts"
import { chromium, type Locator } from "playwright"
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
  await verifyServiceIcons(page)
  const totals = async (expected: number[]) => {
    await page.waitForFunction(
      (n) => document.querySelector(".metric.source strong")?.textContent === String(n),
      expected[0],
    )
    const counts = await page
      .locator(".metric strong")
      .evaluateAll((items) => items.map((item) => Number(item.textContent)))
    assert.deepEqual(counts, expected)
    assert.equal(
      counts[0],
      counts.slice(1).reduce((a, b) => a + b, 0),
    )
  }
  await totals([1, 1, 0, 0])
  assert.equal(await page.getByText("Inspect retry").count(), 0)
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
  await page.getByText("Inspect retry").click()
  const spotlight = page.getByLabel("Retry spotlight")
  await spotlight
    .locator(".spot-actions")
    .getByText(/Acceptance unknown/)
    .waitFor()
  await spotlight.getByText("No latency recorded").waitFor()
  await spotlight.getByText("No response", { exact: true }).waitFor()
  assert.ok(await spotlight.getByText("Retry now").isDisabled())
  await spotlight.getByRole("button", { name: "Reconcile" }).click()
  await spotlight.waitFor({ state: "detached" })
  await page.locator("tbody tr").first().getByText("Reconciled").waitFor()
  await totals([13, 12, 1, 0])
  // Reproduce the post-deploy operator flow through both dialogs and live SSE.
  const transient = async (value: number) => {
    await page.getByRole("button", { name: /^Chaos/ }).click()
    await page.getByLabel("Transient failures").fill(String(value))
    await page.getByRole("button", { name: "Apply changes" }).click()
    await page.locator("dialog").waitFor({ state: "detached" })
    await page.getByRole("button", { name: "New booking" }).waitFor()
    assert.equal((await rpc((c) => c.Snapshot())).chaos.transient, value)
  }
  await transient(10)
  await page.getByRole("button", { name: "New booking" }).click()
  await page.getByRole("radio", { name: /Contrast therapy/ }).check()
  await page.getByRole("button", { name: "Send booking" }).click()
  await page.locator("tbody tr").first().getByText("Failed").waitFor()
  await totals([14, 12, 1, 1])
  await transient(0)
  await page.evaluate(() => window.scrollTo(0, 0))
  const bounds = await page.locator(".map").boundingBox()
  await page.locator('[data-hop="attention"]').click()
  await spotlight.getByText("3 attempts").waitFor()
  const { events } = await rpc((c) => c.Snapshot())
  const failure = events[0]!
  assert.equal(failure.service, "contrast-therapy")
  assert.equal(failure.status, "failed")
  assert.ok(failure.retryRevision)
  assert.ok(await spotlight.getByText("Retry now").isEnabled())
  const calls = events.filter((e) => e.traceId === failure.traceId && e.stage === "crm").reverse()
  assert.deepEqual(
    calls.map((e) => e.attempt?.number),
    [1, 1, 2, 2, 3, 3],
  )
  const records = calls.filter((e) => e.status !== "started")
  assert.deepEqual(await rpc((c) => c.Attempts({ traceId: failure.traceId })), records)
  assert.deepEqual(
    records.map((e) => e.attempt?.backoffMs),
    [50, 100, undefined],
  )
  assert.equal(records.length, 3)
  assert.equal(await spotlight.locator("li").count(), 3)
  assert.equal(await spotlight.locator("canvas,svg:not(button svg)").count(), 0)
  for (const [index, entry] of records.entries()) {
    const row = spotlight.locator("li").nth(index)
    const attempt = entry.attempt!
    assert.equal(attempt.httpStatus, 503)
    assert.ok(typeof attempt.latencyMs === "number" && attempt.latencyMs >= 0)
    assert.equal(attempt.sentAt, calls[index * 2]!.attempt!.sentAt)
    await row.getByText("Attempt #" + (index + 1)).waitFor()
    assert.equal(await row.locator("time").getAttribute("datetime"), new Date(attempt.sentAt).toISOString())
    assert.equal(await row.locator(".attempt-detail p").textContent(), entry.message)
    assert.equal(await row.locator(".response-code").textContent(), "HTTP 503")
    assert.equal(
      await row.locator("div:has(> small)").nth(1).textContent(),
      "Latency" + attempt.latencyMs + " ms",
    )
    assert.equal(
      await row.locator("div:has(> small)").nth(2).textContent(),
      "Backoff" + ["50 ms", "100 ms", "None scheduled"][index],
    )
  }
  assert.deepEqual(await page.locator(".map").boundingBox(), bounds)
  await page.waitForTimeout(460)
  if (process.env.SCREENSHOT)
    await page.screenshot({ path: process.env.SCREENSHOT + ".spot.png", scale: "css" })
  await spotlight.getByText("Inspect trace").click()
  await page
    .getByLabel("Trace inspector")
    .getByText(/declined on all attempts/)
    .waitFor()
  await page.getByLabel("Close trace").click()
  await spotlight.getByText("Replay").click()
  await page.locator(".metric.cache strong").getByText("2").waitFor()
  await totals([15, 12, 2, 1])
  await page.getByText("Back to path").click()
  const boundary = await page.locator(".boundary").boundingBox()
  assert.ok(boundary)
  assert.equal(await page.locator(".boundary code").textContent(), "CRM_SERVICE")
  for (const [id, count] of [
    ["cache", 2],
    ["crm", 13],
  ] as const) {
    const node = page.locator(`[data-hop="${id}"]`)
    const box = await node.boundingBox()
    assert.ok(box && (id === "cache" ? box.x + box.width < boundary.x : box.x > boundary.x))
    await node.click()
    assert.equal(await page.locator("tbody tr").count(), count)
    await node.click()
  }
  await page.locator(".queue").nth(2).click()
  await totals([4, 2, 1, 1])
  await page.locator(".queue").nth(2).click()
  await rpc((c) => c.Configure({ offline: false, transient: 1 }))
  await submit(2, "retry")
  await rpc((c) => c.Configure({ latencyMs: 8500 }))
  await page.evaluate(() => window.scrollTo(0, 0))
  const jobs = Promise.all(services.map((_, i) => submit(i, "live" + i)))
  await page.waitForFunction(
    () =>
      document.querySelector(".metric.pending strong")?.textContent === "5" &&
      document.querySelectorAll("[data-beam]").length === 2,
  )
  await verifyServiceIcons(page)
  await page.waitForTimeout(380)
  const check = () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll("[data-route]"), (g) => ({
        d: [...g.querySelectorAll("path")].map((p) => p.getAttribute("d")),
        width: g.querySelector("path")!.getBBox().width,
        x: +g.querySelector("[data-particle]")!.getAttribute("cx")!,
        y: +g.querySelector("[data-particle]")!.getAttribute("cy")!,
      })),
    )
  const t = Date.now(),
    a = await check()
  if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT, scale: "css" })
  const samples = await page.evaluate(() => {
    const group = document.querySelector('[data-route="crm"]')!
    const paths = [...group.querySelectorAll("path")]
    const bounds = paths[0]!.getBBox()
    function heights(fraction: number) {
      return paths.map((path) => {
        let lo = 0,
          hi = path.getTotalLength()
        for (let n = 0; n < 20; n++) {
          const mid = (lo + hi) / 2
          if (path.getPointAtLength(mid).x < bounds.x + bounds.width * fraction) lo = mid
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
  assert.ok(moving.every((r, i) => Math.abs(r.x - a[i]!.x) > r.width * 0.15))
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
  await page.mouse.move(1, 1)
  await verifyIdle(page)
  await verifyGeometry(page)
  await page.reload()
  await page.getByText("Live", { exact: true }).waitFor()
  await page.locator("tbody tr").first().click()
  await page.getByRole("button", { name: "Replay", exact: true }).click()
  await page.locator("tbody tr").first().getByText("Replayed").waitFor()
  for (const width of [1200, 1024, 768, 540, 320, 390]) {
    await page.setViewportSize({ width, height: 844 })
    await verifyServiceIcons(page)
  }
  await page.evaluate(() => window.scrollTo(0, 0))
  if (process.env.SCREENSHOT)
    await page.screenshot({ path: process.env.SCREENSHOT + ".mobile.png", scale: "css" })
  await verifyGeometry(page)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await rpc((c) => c.Configure({ offline: true, latencyMs: 0 }))
  await submit(0, "second-failure")
  await page.locator("tbody tr").first().getByText("Failed").waitFor()
  await page.evaluate(() => window.scrollTo(0, 160))
  // Exercise the visible controls without Playwright scrolling them to center.
  const clickVisible = async (control: Locator) => {
    const box = await control.boundingBox()
    assert.ok(box && box.y >= 0 && box.y + box.height <= 844)
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  }
  const mobileBox = await page.locator(".map").boundingBox()
  await clickVisible(page.getByText("Inspect retry"))
  await spotlight.getByText("Whole-body cryotherapy").waitFor()
  await page.waitForTimeout(200)
  assert.deepEqual(await page.locator(".map").boundingBox(), mobileBox)
  await clickVisible(spotlight.getByLabel("Next issue"))
  await spotlight.getByText("Contrast therapy").waitFor()
  assert.deepEqual(await page.locator(".map").boundingBox(), mobileBox)
  await clickVisible(spotlight.getByLabel("Previous issue"))
  await spotlight.getByText("Whole-body cryotherapy").waitFor()
  assert.deepEqual(await page.locator(".map").boundingBox(), mobileBox)
  assert.equal(await page.locator("input[type=password]").count(), 0)
  if (process.env.SCREENSHOT)
    await page.screenshot({ path: process.env.SCREENSHOT + ".attempts.png", scale: "css" })
  await rpc((c) => c.Configure({ offline: false, latencyMs: 450 }))
  await clickVisible(spotlight.getByText("Retry now"))
  await spotlight.getByText("4 attempts").waitFor()
  await spotlight.locator(".response-code").getByText("In flight").waitFor()
  await spotlight.getByText("HTTP 201").waitFor()
  assert.ok(await spotlight.getByText("Retry now").isDisabled())
  await clickVisible(page.getByText("Back to path"))
  assert.deepEqual(await page.locator(".map").boundingBox(), mobileBox)
  await clickVisible(page.getByText("Inspect retry"))
  await spotlight.getByText("Contrast therapy").waitFor()
  await clickVisible(spotlight.getByText("Retry now"))
  await spotlight.getByText("HTTP 201").waitFor()
  const recovered = await rpc((c) => c.Attempts({ traceId: failure.traceId }))
  assert.deepEqual(
    recovered.map((e) => e.attempt?.httpStatus),
    [503, 503, 503, 201],
  )
  assert.deepEqual(errors, [])
  console.log("Mission Control passed desktop, mobile, static service icons, beam motion, and replay checks")
} finally {
  await browser.close()
  await mf.dispose()
}
