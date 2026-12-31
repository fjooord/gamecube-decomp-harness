import { expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { reviewPair } from "../pair"
import { reviewInput, type Reviewer } from "../review"
import { Journal } from "../store"

const job = { unit: "timer", symbol: "tick", source: "timer.cpp" }
const patch = "@@ -1 +1 @@\n-int t;\n+long t;"
const input = reviewInput(job, patch, "use the declared type", "int t;", "long t;")
const check = { status: "passed" as const, score_before: 95, score_after: 100, patch, reasons: [] }
const answer = { classified: true, text: JSON.stringify({ class: "plausible", why: "Matches the declaration.", lines: [], hint: "" }),
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }

function read(journal: Journal, second: Reviewer) {
  return reviewPair(input, async () => answer, second, journal, journal.start(job), check, () => {})
}

test("a long second reading keeps its work beyond five minutes and times out at ten", async () => {
  const j = new Journal(":memory:")
  try {
    await Effect.runPromise(Effect.gen(function* () {
      let calls = 0
      let aborted = 0
      const waiting = Promise.withResolvers<typeof answer>()
      const reader: Reviewer = async (_, signal) => {
        calls++
        signal.addEventListener("abort", () => aborted++)
        return waiting.promise
      }
      const slow = yield* Effect.forkChild(read(j, reader))
      yield* TestClock.adjust("6 minutes")
      expect(calls).toBe(1)
      expect(aborted).toBe(0)
      waiting.resolve(answer)
      expect((yield* Fiber.join(slow)).verdict).toBe("natural")
      const hung = yield* Effect.forkChild(read(j, async (_, signal) => {
        signal.addEventListener("abort", () => aborted++)
        return new Promise(() => {})
      }))
      yield* TestClock.adjust("10 minutes")
      expect(yield* Fiber.join(hung)).toMatchObject({ verdict: "held", why: "no second reading" })
      expect(aborted).toBe(1)
    }).pipe(Effect.provide(TestClock.layer())))
  } finally { j.db.close() }
})

test("only 16 second readers start together and the next gets a full window", async () => {
  const j = new Journal(":memory:")
  try {
    await Effect.runPromise(Effect.gen(function* () {
      const last = Promise.withResolvers<typeof answer>()
      let calls = 0
      const reader: Reviewer = async () => ++calls <= 16 ? new Promise(() => {}) : last.promise
      const batch = yield* Effect.forkChild(Effect.all(
        Array.from({ length: 17 }, () => read(j, reader)), { concurrency: "unbounded" }))
      yield* TestClock.adjust("9 minutes")
      expect(calls).toBe(16)
      expect(j.db.query("SELECT count(*) n FROM event WHERE kind='review-pending'").get()).toEqual({ n: 17 })
      yield* TestClock.adjust("9 minutes")
      expect(calls).toBe(17)
      last.resolve(answer)
      const results = yield* Fiber.join(batch)
      expect(results.filter(r => r.verdict === "held")).toHaveLength(16)
      expect(results.filter(r => r.verdict === "natural")).toHaveLength(1)
    }).pipe(Effect.provide(TestClock.layer())))
  } finally { j.db.close() }
})
