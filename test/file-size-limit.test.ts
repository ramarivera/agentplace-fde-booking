import { globSync, readFileSync } from "node:fs"
import { expect, it } from "vitest"

it("keeps each source, test and fixture within 800 physical lines", () => {
  const files = globSync(["{apps,packages,infra,test}/**/*.{ts,tsx,html,css,json}", "*.ts"], {
    exclude: ["**/node_modules/**", "**/dist/**"],
  })
  expect(files.length).toBeGreaterThan(0)
  for (const path of files) {
    const lines = readFileSync(path, "utf8").replace(/\n$/, "").split("\n")
    expect(lines.length, path).toBeLessThanOrEqual(800)
  }
})
