import { expect, test } from "bun:test"
import { Journal } from "../store"
import { Reader, outcome } from "../view/reader"

const job = { unit: "unit", symbol: "add", source: "src/add.c", place: 1, places: 2, waiting: 3 }
const usage = { input: 20, cacheWrite: 2, cacheRead: 100, output: 10 }
const check = { status: "passed", score_before: 95, score_after: 100, reasons: [], patch: "+return a+b;" }

test("the reader sends only changed jobs and new timeline entries", () => {
  const journal = new Journal(":memory:")
  const id = journal.start(job)
  journal.start({ ...job, symbol: "subtract", place: 2, waiting: 2 })
  const reader = new Reader(journal.db)
  const before = reader.read()
  expect(before.rows).toHaveLength(2)
  expect(before.waiting).toBe(2)
  journal.event(id, "initial", { score: 95 })
  journal.event(id, "message", { role: "assistant", usage })
  journal.test(id, "Swap terms", "Fewer moves", "", { id: "a", score: 80, ms: 5, error: null })
  journal.event(id, "retry", { attempt: 2 })
  const after = reader.read(before.cursor)
  expect(after.rows).toHaveLength(1)
  expect(after.rows[0]).toMatchObject({ place: 1, initial: 95, best: 80, tests: 1, step: "Model retry 2" })
  expect(after.tokens).toEqual({ input: 22, cached: 100, output: 10 })
  expect(reader.read(before.cursor, id).events).toHaveLength(4)
  expect(reader.read(after.cursor).rows).toEqual([])
  expect(reader.read(after.cursor, id).events).toEqual([])
  expect(reader.read(0, "", "today", Date.now() + 100).tokens.input).toBe(0)
  journal.db.close()
})

test("review outcomes never turn clues or unsure results into natural matches", () => {
  const journal = new Journal(":memory:")
  const reader = new Reader(journal.db)
  for (const verdict of ["", "natural", "nudge", "unsure"]) {
    const id = journal.start(job)
    if (verdict) journal.event(id, "reviewer", {})
    journal.event(id, "check", check)
    if (verdict) {
      journal.event(id, "review-retry", { attempt: 1 })
      expect(reader.read(0, id).rows[0].step).toBe("Review retry 1")
      journal.event(id, "review", { verdict, usage })
    } else expect(reader.read().gate).toBe(false)
    journal.end(id, verdict === "nudge" ? "clue" : "passed", {
      check: verdict === "nudge" ? { ...check, score_after: 98 } : check
    })
    expect(reader.read(0, id).tries.length).toBe(reader.read().rows.length - 1)
  }
  const result = reader.read()
  expect(result.rows.map(outcome)).toEqual(["Unreviewed", "Natural", "Clue", "Needs review"])
  expect(result.rows.filter((r) => r.exact)).toHaveLength(4)
  expect(result.rows[2].final).toBe(98)
  expect(result.tokens.output).toBe(30)
  journal.db.close()
})

test("old journals preserve a saved gain after a failure and infer concurrent places", () => {
  const journal = new Journal(":memory:")
  const old = { unit: job.unit, symbol: job.symbol, source: job.source }
  const id = journal.start(old)
  journal.start(old)
  journal.event(id, "message", { role: "user", content: [{ text: 'First diff: {"score":91}\nLibrary: []' }] })
  journal.accept(id, { ...check, score_after: 97 })
  journal.end(id, "failed", { error: "write-up failed\nstack" })
  const result = new Reader(journal.db).read()
  expect(result.inferred).toBe(true)
  expect(result.waiting).toBeNull()
  expect(result.places).toBe(2)
  expect(result.rows[0]).toMatchObject({ initial: 91, final: 97, reason: "write-up failed" })
  expect(outcome(result.rows[0])).toBe("Failed")
  expect(result.rows[1].initial).toBeNull()
  journal.db.close()
})

test("a replay restart invalidates the browser cursor, including repeated job IDs", () => {
  const journal = new Journal(":memory:")
  journal.db.run("CREATE TABLE replay(clock,finished,generation); INSERT INTO replay VALUES (10,0,1)")
  journal.start(job)
  const reader = new Reader(journal.db)
  const old = reader.read()
  journal.db.run("UPDATE replay SET generation=2, clock=5")
  const next = reader.read(old.cursor)
  expect(next.instance).not.toBe(old.instance)
  expect(next.now).toBe(5)
  expect(next.rows).toHaveLength(1)
  journal.db.close()
})
