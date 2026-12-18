import { strict as assert } from "node:assert"
import type { Page } from "playwright"

export async function verifyUnlock(page: Page) {
  const field = page.getByLabel("Operator token")
  await field.waitFor()
  assert.equal(await page.locator(".beams").count(), 0)
  assert.ok(
    await field.evaluate(
      (input) =>
        input.matches(
          "input[type=password][autocomplete=off][name=operator-key-ephemeral][data-1p-ignore][data-lpignore=true][data-bwignore=true]",
        ) && !input.closest("form"),
    ),
  )
  for (const method of ["keyboard", "click"]) {
    await field.fill("test-operator")
    await field.evaluate((input) =>
      input.addEventListener(
        "blur",
        () => {
          document.body.dataset.blurred = "yes"
        },
        { once: true },
      ),
    )
    if (method === "keyboard") await field.press("Enter")
    else await page.getByRole("button", { name: "Unlock" }).click()
    await page.getByText("Live", { exact: true }).waitFor()
    assert.equal(await page.locator("body").getAttribute("data-blurred"), "yes")
    await page.evaluate(() => delete document.body.dataset.blurred)
    assert.equal(await page.locator('input[type="password"]').count(), 0)
    if (method === "keyboard") {
      await page.getByRole("button", { name: "Lock Mission Control" }).click()
      await field.waitFor()
      assert.equal(await field.inputValue(), "")
      assert.equal(await page.evaluate(() => sessionStorage.getItem("formlab.token")), null)
    }
  }
}

export async function verifyIdle(page: Page) {
  await page.waitForFunction(
    () => !document.querySelector(".metric.pending") && !document.querySelector("[data-beam]"),
  )
  const particles = () =>
    page.locator("[data-particle]").evaluateAll((dots) =>
      dots.map((dot) => ({
        route: dot.getAttribute("data-particle"),
        opacity: Number(getComputedStyle(dot).opacity) * Number(getComputedStyle(dot.parentElement!).opacity),
        x: Number(dot.getAttribute("cx")),
      })),
    )
  await page.waitForTimeout(200)
  const before = await particles()
  assert.equal(before.length, 5)
  const visible = await page.locator(".beams g:has(> [data-particle]) [data-center]").evaluateAll(
    (paths) =>
      paths.filter((path) => {
        const ribbon = path.parentElement!
        return (
          Number(getComputedStyle(ribbon).opacity) * Number(getComputedStyle(ribbon.parentElement!).opacity) >
          0
        )
      }).length,
  )
  assert.equal(before.length, visible)
  await page.waitForTimeout(240)
  const moving = await particles()
  for (const [index, dot] of moving.entries()) {
    assert.equal(dot.route, before[index]!.route)
    assert.ok(Math.abs(dot.x - before[index]!.x) > 5)
    assert.ok(Math.abs(dot.opacity - 0.85) < 0.01)
  }
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.waitForTimeout(80)
  const still = await particles()
  await page.waitForTimeout(200)
  assert.deepEqual(await particles(), still)
  await page.emulateMedia({ reducedMotion: "no-preference" })
}

export async function verifyGeometry(page: Page) {
  const boxes = () =>
    page.locator(".flow, .map, .beams, .stage, .queue").evaluateAll((nodes) =>
      nodes.map((node) => {
        const { x, y, width, height } = node.getBoundingClientRect()
        return [x + scrollX, y + scrollY, width, height]
      }),
    )
  // CLS excludes recent input. Check geometry independently so clicks cannot mask movement.
  const shifts = await page.evaluateHandle(() => {
    let score = 0
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const shift = entry as PerformanceEntry & { hadRecentInput: boolean; value: number }
        if (!shift.hadRecentInput) score += shift.value
      }
    })
    observer.observe({ type: "layout-shift" })
    return () => {
      observer.disconnect()
      return score
    }
  })
  const initial = await boxes()
  const stable = async (label: string) => {
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    assert.deepEqual(await boxes(), initial, label)
  }
  for (const selector of [".stage", ".queue"]) {
    for (const target of await page.locator(selector).all()) {
      await target.click()
      assert.equal(await target.getAttribute("aria-pressed"), "true")
      await stable(selector)
      await page.locator(".picks button").first().click()
      await stable("clear " + selector)
    }
  }
  await page.locator(".metric.synced").click()
  await stable("synced filter")
  await page.locator(".metric.synced").click()
  await page.getByLabel("Filter by status").selectOption("reconciled")
  await stable("status dropdown")
  await page.getByLabel("Filter by status").selectOption("")
  for (const button of ["New booking", "Chaos"]) {
    await page.getByRole("button", { name: button }).click()
    await page.locator("dialog[open]").waitFor()
    assert.equal(await page.locator("input[type=password]").count(), 0)
    await stable(button)
    if (button === "Chaos") await page.keyboard.press("Escape")
    else await page.getByRole("button", { name: "Close dialog" }).click()
    await page.locator("dialog").waitFor({ state: "detached" })
    await stable("close " + button)
  }
  await page.locator("tbody tr").first().click()
  await page.getByLabel("Trace inspector").waitFor()
  await stable("trace")
  await page.getByRole("button", { name: "Close trace" }).click()
  await stable("close trace")
  assert.equal(await shifts.evaluate((read) => read()), 0)
  await shifts.dispose()
}

// Called after the first booking, while the other four services have no traffic.
export async function verifyRosettes(page: Page) {
  const sample = () =>
    page.locator(".queue").evaluateAll((cards) =>
      cards.map((card) => {
        const group = card.querySelector(".rosette > g")!
        const { x, y, width, height } = card.getBoundingClientRect()
        return {
          count: Number(card.querySelector("strong")!.textContent),
          spokes: group.children.length,
          transform: getComputedStyle(group).transform,
          box: [x, y, width, height],
        }
      }),
    )
  const before = await sample()
  assert.deepEqual(
    before.map((card) => card.count),
    [1, 0, 0, 0, 0],
  )
  assert.ok(before.every((card) => card.spokes === 16))
  await page.waitForTimeout(300)
  const after = await sample()
  assert.notEqual(after[0]!.transform, before[0]!.transform)
  assert.deepEqual(after.slice(1), before.slice(1))
  assert.deepEqual(after[0]!.box, before[0]!.box)
  await page.emulateMedia({ reducedMotion: "reduce" })
  assert.ok((await sample()).every((card) => card.transform === "none"))
  await page.emulateMedia({ reducedMotion: "no-preference" })
}
