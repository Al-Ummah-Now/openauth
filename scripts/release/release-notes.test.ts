import { expect, test } from "bun:test"
import { releaseNotes } from "./release-notes.mjs"

test("generates bilingual notes and redacts security details", () => {
  const result = releaseNotes({
    repository: "Al-Ummah-Now/openauth",
    tag: "v1.5.1",
    previousTag: "v1.5.0",
    publishedAt: "2026-12-12T00:00:00.000Z",
    prs: [
      {
        number: 1,
        title: "feat: Add a provider",
        body: "Release note: You can use a new provider.\nRelease note (ar): يمكنك استخدام مزوّد جديد.",
      },
      {
        number: 2,
        title: "security: private details",
        body: "Release note: private details\nRelease note (ar): أصلحنا مشكلة أمنية.",
      },
    ],
  })
  expect(result.products[0].summary).toEqual({
    en: "You can use a new provider.",
    ar: "يمكنك استخدام مزوّد جديد.",
  })
  expect(result.products[0].highlights).toEqual([
    { kind: "security", en: "Security fix", ar: "إصلاح أمني" },
  ])
  expect(JSON.stringify(result)).not.toContain("private details")
  expect(result.compareUrl).toEndWith("/compare/v1.5.0...v1.5.1")
})
