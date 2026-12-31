import { expect, test } from "bun:test"
import { Effect } from "effect"
import { classify, exactEdits, review, reviewInput } from "../review"
import { Journal } from "../store"

const job = { symbol: "tick", source: "timer.cpp", unit: "timer" }
const why = "The value has no consumer."
const forced = { class: "trick" as const, lines: ["int spare = count;"], why, hint: "Check whether the saved count is ever read." }

test("a class determines the verdict, and only a trick supplies forced lines and a hint", () => {
  for (const grade of ["supported", "plausible"]) {
    const clean = { class: grade, lines: [], why: "The old count is read after the write.", hint: "" }
    expect(classify(JSON.stringify(clean))).toMatchObject({ class: grade, verdict: "natural", why: clean.why })
    expect(classify(JSON.stringify({ ...clean, lines: forced.lines }))).toBeUndefined()
    expect(classify(JSON.stringify({ ...clean, hint: forced.hint }))).toBeUndefined()
  }
  expect(classify(JSON.stringify(forced))).toEqual({ ...forced, verdict: "nudge" })
  for (const invalid of [{ lines: [] }, { lines: [" "] }, { hint: "  " }, { why: "" }, { verdict: "natural" }, { class: "maybe" }])
    expect(classify(JSON.stringify({ ...forced, ...invalid }))).toBeUndefined()
})

test("the CLI cannot bypass classification with a legacy natural answer", async () => {
  const input = reviewInput(job, "+int spare = count;", "claim", "before", "after")
  const unreadable: number[] = []
  const usage = { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 }
  const result = await Effect.runPromise(review(input, async () => ({
    classified: true, usage, text: JSON.stringify(unreadable.length ? forced : { verdict: "natural", lines: [], why })
  }), () => {}, n => unreadable.push(n)))
  expect(unreadable).toEqual([1])
  expect(result).toMatchObject({ ...forced, verdict: "nudge", attempt: 2 })
})

test("only real exact test edits from this job and version reach the judge", () => {
  const journal = new Journal(":memory:")
  try {
    const id = journal.start(job)
    const patch = "--- a/timer.cpp\n+++ b/timer.cpp\n@@ -2 +2 @@\n context\n-count\n+total\n"
    const save = (jobId: string, commit: string, score: number, decided_by: string, change: string) => {
      const result = { id: "private label", commit, score, decided_by, error: null, ms: 1 }
      journal.test(jobId, "private idea", "private expectation", change, result)
    }
    save(journal.start(job), "a", 100, "real", "+other job")
    save(id, "b", 100, "real", "+old checkout")
    save(id, "a", 100, "blood", "+unconfirmed")
    save(id, "a", 99, "real", "+near")
    save(id, "a", 100, "real", patch)
    save(id, "a", 100, "real", patch)
    const input = reviewInput(job, "", "", "", "", [], undefined, journal.exactTests(id, "a"), true)
    expect(input.stackOnly).toBe(true)
    expect(input.exactTests).toEqual(["+++ b/timer.cpp\n@@ -2 +2 @@\n-count\n+total"])
    expect(journal.exactTests(id)).toEqual([])
    expect(exactEdits(Array.from({ length: 10 }, (_, i) => "+" + i + "x".repeat(2000))).map(s => s.length))
      .toEqual(Array(8).fill(1200))
  } finally { journal.db.close() }
})
