import { expect, test } from "bun:test"
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Journal } from "../store"
import { Reader, outcome } from "../view/reader"
import { viewerJournal } from "../view/server"

const job = { unit: "unit", symbol: "add", source: "src/add.c", place: 1, places: 2, waiting: 3 }
const usage = { input: 20, cacheWrite: 2, cacheRead: 100, output: 10 }
const check = { status: "passed", score_before: 95, score_after: 100, reasons: [], patch: "+return a+b;" }

test("the viewer reopens a replaced journal and retries after a missing or broken backup", () => {
  const dir = mkdtempSync(join(tmpdir(), "journal-"))
  const path = join(dir, "run.sqlite")
  const backup = join(dir, "next.sqlite")
  const source = viewerJournal(path, true)
  function replace(symbol: string) {
    const journal = new Journal(backup)
    journal.db.run("PRAGMA journal_mode=DELETE")
    journal.start({ ...job, symbol })
    journal.db.close()
    renameSync(backup, path)
  }
  try {
    replace("first")
    const first = source.open().reader.read()
    expect(source.open().reader.read(first.cursor).rows).toEqual([])
    replace("second")
    const next = source.open().reader.read()
    expect(next.instance).not.toBe(first.instance)
    expect(next.rows.map(row => row.symbol)).toEqual(["second"])
    expect(next.snapshot).toBe(true)
    expect(() => source.open().journal.start(job)).toThrow()
    renameSync(path, join(dir, "old.sqlite"))
    expect(() => source.open()).toThrow()
    writeFileSync(path, "not a database")
    expect(() => source.open()).toThrow()
    replace("third")
    expect(source.open().reader.read().rows.map(row => row.symbol)).toEqual(["third"])
  } finally {
    source.close()
    rmSync(dir, { recursive: true })
  }
})

test("the reader sends only changed jobs and new timeline entries", () => {
  const journal = new Journal(":memory:")
  const id = journal.start(job)
  const other = { ...job, symbol: "subtract", place: 2, waiting: 2 }
  journal.start(other)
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

test("continued replies do not reset the last tool or test clock", () => {
  const journal = new Journal(":memory:")
  const id = journal.start(job)
  const reader = new Reader(journal.db)
  journal.event(id, "call", { toolName: "test_variants" }, 0, 1000)
  journal.event(id, "test", { score: 99, idea: "A" }, 0, 2000)
  journal.event(id, "message", { role: "assistant", content: [] }, 0, 62000)
  journal.event(id, "message", { role: "assistant", content: [] }, 0, 182000)
  journal.event(id, "message", { role: "assistant", content: [{ type: "toolCall" }] }, 0, 183000)
  const before = reader.read()
  expect(before.rows[0]).toMatchObject({ last: 183000, lastCall: 1000, lastTest: 2000, replies: 2, gapMs: 181000 })
  journal.event(id, "call", { toolName: "diff" }, 0, 184000)
  expect(reader.read(before.cursor).rows[0]).toMatchObject({ replies: 0, maxReplies: 2, lastCall: 184000, lastTest: 2000 })
  journal.db.close()
})

test("CLI write-up errors stay visible without losing a saved natural patch", () => {
  const journal = new Journal(":memory:")
  const id = journal.start(job)
  const reader = new Reader(journal.db)
  journal.event(id, "initial", { score: 95 })
  journal.event(id, "check", check)
  journal.event(id, "review", { verdict: "natural" })
  journal.accept(id, { ...check, review: { verdict: "natural" } })
  journal.event(id, "write-up", "Matched")
  const before = reader.read()
  journal.event(id, "write-up-error", "Write-up timed out.")
  journal.end(id, "passed", { stoppedBy: "passed" })
  const after = reader.read(before.cursor, id)
  expect(after.rows[0]).toMatchObject({
    status: "passed", reason: "passed · Write-up failed", initial: 95, final: 100, savedNatural: true
  })
  expect(after.events.map(e => e.kind)).toEqual(["write-up-error", "closed"])
  journal.db.close()
})

test("new jobs appended to a recording keep their own live provenance", () => {
  const journal = new Journal(":memory:")
  const old = journal.start(job)
  journal.db.run("UPDATE event SET data=json_set(data,'$.afterRun',json('true')) WHERE kind='start'")
  journal.end(old, "passed", { check })
  const reader = new Reader(journal.db)
  const before = reader.read()
  expect(before).toMatchObject({ afterRun: true, recorded: 1 })
  const live = journal.start(job)
  const next = reader.read(before.cursor)
  expect(next).toMatchObject({ afterRun: false, recorded: 1 })
  expect(next.rows).toHaveLength(1)
  expect(reader.read(0, old).afterRun).toBe(true)
  expect(reader.read(0, live).afterRun).toBe(false)
  journal.db.close()
})

test("a test hit, a check, a review and a saved natural patch are distinct facts", () => {
  const journal = new Journal(":memory:")
  const id = journal.start(job)
  const reader = new Reader(journal.db)
  journal.event(id, "test", { score: 100 })
  journal.event(id, "test", { score: 100 })
  expect(reader.read().rows[0]).toMatchObject({ perfectTests: 2, exact: false, savedNatural: false })
  journal.event(id, "check", check)
  journal.event(id, "review", { verdict: "natural" })
  journal.end(id, "passed", { check: { ...check, score_after: 97 } })
  expect(reader.read().rows[0]).toMatchObject({ exact: true, final: 97, savedNatural: false })
  const another = journal.start(job)
  journal.accept(another, { ...check, review: { verdict: "natural" } })
  journal.end(another, "interrupted", {})
  const result = reader.read(0, another)
  expect(result.rows[0]).toMatchObject({ savedNatural: true, final: 100, status: "interrupted" })
  expect(result.tries.map(r => r.id)).toEqual([id])
  expect(JSON.stringify(reader.read())).not.toContain(check.patch)
  journal.db.close()
})
