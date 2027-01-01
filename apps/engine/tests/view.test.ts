import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { copyFileSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Journal } from "../store"
import { recorder } from "../measure"
import { historyPath, readBuilds } from "../measure/history"
import { Reader, outcome } from "../view/reader"
import { viewerHistory } from "../view/history"
import { agentPrompts, judgePending, viewerJournal } from "../view/server"
import { system, workerPrompt } from "../prompt"
import { question, inspection, precedentGuide } from "../review"

const job = { unit: "unit", symbol: "add", source: "src/add.c", place: 1, places: 2, waiting: 3 }
const usage = { input: 20, cacheWrite: 2, cacheRead: 100, output: 10 }
const check = { status: "passed", score_before: 95, score_after: 100, reasons: [], patch: "+return a+b;" }

test("new build fields and outcomes do not hide other reports or weaken the writer's checks", () => {
  const dir = mkdtempSync(join(tmpdir(), "viewer-history-"))
  const j = new Journal(join(dir, "run.db"))
  const db = new Database(historyPath(j.db), { create: true })
  try {
    const first = j.start(job)
    const base = { exact: 2, total: 5, matchedBytes: 23, codeBytes: 50, report: "first", changes: [] }
    recorder(db, first).record(null, base)
    const add = (seq: number, value: unknown) => db.run("INSERT INTO build VALUES (?,?,?,?,?,?)",
      [seq, first, seq, "job" + seq, "", JSON.stringify(value)])
    add(2, { reason: "new engine refusal" })
    add(3, { ...base, exact: 3, future: "private", rechecked: "future shape", changes: null })
    add(4, { ...base, exact: 4, codeRight: { unit: "one", symbol: "two", bytes: 12, parent: "base" } })
    add(5, { report: "broken" })
    expect(readBuilds(j.db, 0).state).toBe("unavailable")
    const live = viewerHistory(j.db, 0)
    expect(live).toMatchObject({ state: "ok", builds: [
      { seq: 1 }, { seq: 3, result: { exact: 3, changes: [] } }, { seq: 4, result: { exact: 4, codeRight: { bytes: 12 } } }
    ], buildIssues: [
      { seq: 2, kind: "refusal", missing: "refusal reason" },
      { seq: 3, kind: "details", missing: "future, function changes, compiler recheck" },
      { seq: 5, kind: "measurement" }
    ] })
    expect(JSON.stringify(live)).not.toContain("private")
    expect(viewerHistory(j.db, 4)).toMatchObject({ builds: [], buildIssues: [{ seq: 5 }] })
    expect(viewerHistory(j.db, 0, undefined, 4, 88).state).toBe("unavailable")
    db.run("UPDATE build SET journal='unrelated' WHERE seq=3")
    expect(viewerHistory(j.db, 1).state).toBe("unavailable")
  } finally {
    db.close()
    j.db.close()
    rmSync(dir, { recursive: true })
  }
})

test("both readings survive the saved check and a hold keeps the answers after the audit", () => {
  const j = new Journal(":memory:")
  try {
    const reader = new Reader(j.db)
    const first = { model: "first", class: "supported", verdict: "natural", why: "Used here", lines: ["private"] }
    const second = { model: "second", class: "plausible", verdict: "natural", why: "Ordinary access" }
    const id = j.start(job)
    j.event(id, "review-pending", { first, patch: "private" })
    const pending = reader.read()
    expect(pending.rows[0]).toMatchObject({ verdict: "pending", step: "Second judge checking", savedNatural: false })
    j.event(id, "review", { ...first, first, second })
    j.end(id, "passed", { check: { ...check, review: { verdict: "natural", class: "supported" } } })
    const saved = reader.read(pending.cursor)
    expect(saved.rows[0]).toMatchObject({ savedNatural: true, readings: {
      first: { grade: "supported", why: first.why }, second: { grade: "plausible", why: second.why } } })
    expect(JSON.stringify(saved)).not.toContain("private")
    const hold = j.start(job)
    j.event(hold, "review", { verdict: "held", first, second: { ...second, verdict: "nudge", class: "trick" } })
    j.end(hold, "held", {})
    const held = reader.read(saved.cursor)
    expect(held.rows[0]).toMatchObject({ status: "held", final: null, savedNatural: false })
    j.event(hold, "review", { by: "audit", verdict: "nudge", class: "trick", why: "Audit reason" })
    j.event(hold, "settled", { status: "clue", decision: "refuse", reason: "Audit reason" })
    expect(reader.read(held.cursor).rows[0]).toMatchObject({ status: "clue", reviewBy: "audit",
      audit: { accepted: false, reason: "Audit reason" }, readings: { second: { grade: "trick" } } })
  } finally { j.db.close() }
})

test("only an integrated retry removes the original hold from live and replayed counts", () => {
  const j = new Journal(":memory:")
  try {
    const reader = new Reader(j.db)
    const id = j.start(job)
    j.event(id, "review", { verdict: "held", why: "no second reading",
      first: { verdict: "natural", class: "supported", why: "Used here" } })
    j.end(id, "held", {})
    j.event(id, "held-review-ended", { resolved: false, job: "failed" })
    const held = reader.read()
    expect(held.rows[0].status).toBe("held")
    j.event(id, "held-review-ended", { resolved: true, job: "fresh" })
    for (const result of [reader.read(held.cursor), new Reader(j.db).read()]) {
      expect(result.rows[0]).toMatchObject({ status: "retried", verdict: "retried", savedNatural: false,
        final: null, readings: { first: { grade: "supported" } } })
      expect(result.rows[0].heldReason).toBeUndefined()
    }
  } finally { j.db.close() }
})

test("a shared repair job shares its worker's place while a standalone import occupies its own", () => {
  const journal = new Journal(":memory:")
  try {
    const reader = new Reader(journal.db)
    const worker = journal.start({ ...job, places: 2, waiting: 8 })
    const child = journal.start({ unit: job.unit, source: job.source, symbol: job.symbol, origin: "shared repair", from: worker })
    const running = reader.read()
    expect(running).toMatchObject({ activeCount: 1, places: 2, waiting: 8, inferred: false })
    expect(running.rows[1]).toMatchObject({ repairOf: worker, place: 1 })
    expect(reader.read(0, worker).tries[0].id).toBe(child)
    journal.end(child, "passed", { check: { ...check, repair: true, score_after: 98, integrated: "abc" } })
    expect(reader.read(running.cursor)).toMatchObject({ activeCount: 1, rows: [{ final: 98, savedNatural: false }] })
    const imported = journal.start({ ...job, place: 2, places: 2, origin: "import", from: "library.json" })
    expect(reader.read().activeCount).toBe(2)
    journal.end(imported, "nothing", {})
    journal.end(worker, "nothing", {})
    expect(reader.read().activeCount).toBe(0)
  } finally { journal.db.close() }
})

test("overwriting a journal in place resets cached rows and both browser cursors", () => {
  const dir = mkdtempSync(join(tmpdir(), "journal-copy-"))
  const path = join(dir, "run.sqlite"), replacement = join(dir, "new.sqlite")
  const source = viewerJournal(path, true)
  function record(file: string, symbols: string[], exact: number) {
    const j = new Journal(file)
    j.db.run("PRAGMA journal_mode=DELETE")
    const builds = new Database(historyPath(j.db), { create: true })
    for (const symbol of symbols) {
      const id = j.start({ ...job, symbol })
      j.end(id, "nothing", {})
      if (symbol === symbols[0]) recorder(builds, id).record(null, {
        exact, total: 100, matchedBytes: exact, codeBytes: 100, report: symbol, changes: []
      })
    }
    builds.close()
    j.db.close()
  }
  try {
    record(path, ["old"], 10)
    const inode = statSync(path).ino
    const old = source.open()
    const first = old.reader.read()
    const [baseline] = readBuilds(old.journal.db, 0).builds
    expect(baseline.result).toMatchObject({ exact: 10 })
    for (const symbols of [["new"], ["other", "extra"]]) {
      record(replacement, symbols, 80)
      copyFileSync(replacement, path)
      copyFileSync(replacement + ".builds.sqlite", path + ".builds.sqlite")
      expect(statSync(path).ino).toBe(inode)
      const { journal, reader } = source.open()
      const same = reader.instance === first.instance
      const data = reader.read(same ? first.cursor : 0)
      const history = readBuilds(journal.db, same ? baseline.seq : 0)
      expect(data.instance).not.toBe(first.instance)
      expect(data.rows.map(r => r.symbol)).toEqual(symbols)
      expect(history.builds.map(b => b.result)).toMatchObject([{ exact: 80 }])
      expect(source.open().reader.read(data.cursor).rows).toEqual([])
      rmSync(replacement)
      rmSync(replacement + ".builds.sqlite")
    }
  } finally {
    source.close()
    rmSync(dir, { recursive: true })
  }
})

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

test("an append preserves the instance but restoring an earlier copy of the same run resets it", () => {
  const dir = mkdtempSync(join(tmpdir(), "journal-restore-"))
  const path = join(dir, "run.sqlite"), backup = join(dir, "saved.sqlite")
  const source = viewerJournal(path, false)
  try {
    const writer = new Journal(path)
    writer.db.run("PRAGMA journal_mode=DELETE")
    writer.start(job)
    copyFileSync(path, backup)
    const first = source.open().reader.read()
    writer.start({ ...job, symbol: "later" })
    writer.db.close()
    const later = source.open().reader.read(first.cursor)
    expect(later.instance).toBe(first.instance)
    expect(later.rows.map(r => r.symbol)).toEqual(["later"])
    copyFileSync(backup, path)
    const restored = source.open().reader.read()
    expect(restored.instance).not.toBe(later.instance)
    expect(restored.rows.map(r => r.symbol)).toEqual([job.symbol])
  } finally {
    source.close()
    rmSync(dir, { recursive: true })
  }
})

test("the worker model comes from its model event, independently of the gate reviewer", () => {
  const journal = new Journal(":memory:")
  const id = journal.start(job)
  const reader = new Reader(journal.db)
  const before = reader.read()
  journal.event(id, "model", { model: "claude-opus-5-6", thinking: "high" })
  journal.event(id, "reviewer", { model: "other" })
  expect(reader.read(before.cursor).rows[0]).toMatchObject({ model: "claude-opus-5-6", thinking: "high" })
  journal.db.close()
})

test("a perfect search hint is not a search solve if a worker had to finish it", () => {
  const journal = new Journal(":memory:")
  const reader = new Reader(journal.db)
  const assisted = journal.start(job)
  journal.event(assisted, "search", { status: "matched", solved: false, score: 100 })
  journal.event(assisted, "model", { model: "worker" })
  journal.event(assisted, "integration", { seq: 2, result: { report: "one" } })
  journal.end(assisted, "passed", { check })
  const solved = journal.start(job)
  journal.event(solved, "integration", { seq: 3, result: { report: "two" } })
  journal.event(solved, "search", { status: "matched", solved: true, score: 100 })
  journal.end(solved, "passed", { check: { ...check, origin: "search", integrated: "two" }, origin: "search" })
  expect(reader.read().rows.map(r => !!r.searchSolved)).toEqual([false, true])
  journal.db.close()
})

test("a switch replaces both cursors, corrects old natural verdicts and separates later imports", () => {
  const journal = new Journal(":memory:")
  const reader = new Reader(journal.db)
  const old = journal.start(job)
  const kept = journal.start({ ...job, symbol: "kept" })
  for (const id of [old, kept]) journal.end(id, "passed", { check: { ...check, review: { verdict: "natural" } } })
  const before = reader.read()
  journal.event(old, "switch", {})
  journal.event(old, "review", { correction: true, verdict: "nudge", why: "Forced layout", patch: "private" })
  journal.event(kept, "integration", { seq: 2, result: { report: "old" } })
  const imported = journal.start({ ...job, origin: "import", from: "batch.json", commit: "first" })
  journal.event(imported, "integration", { seq: 3, result: { reason: "repair gate failed", detail: "Lost the gain in tick." } })
  const next = reader.read(before.cursor)
  expect(next.instance).not.toBe(before.instance)
  expect(next.correction).toMatchObject({ through: 2, nudges: 1 })
  expect(next.rows).toHaveLength(3)
  expect(next.rows[0]).toMatchObject({ savedNatural: false, status: "clue", reason: "Forced layout" })
  expect(next.rows[2]).toMatchObject({ importFile: "batch.json", integration: { reason: "Lost the gain in tick." } })
  journal.event(imported, "integration", { seq: 4, result: { report: "second" } })
  const accepted = reader.read(next.cursor, imported)
  expect(accepted.rows[0].integration).toEqual({ seq: 4 })
  expect(accepted.correction?.through).toBe(2)
  journal.db.close()
})

test("a rule nudge survives a clue, but a later decision replaces its attribution and explanation", () => {
  const j = new Journal(":memory:")
  try {
    const reader = new Reader(j.db)
    const rule = { verdict: "nudge", class: "trick", by: "rule", why: "Only the stack differs.",
      lines: ["private-line"], patch: "private-patch", hint: "Take this edit out." }
    const id = j.start(job)
    j.event(id, "check", check)
    j.event(id, "review", rule)
    const first = reader.read()
    expect(first.rows[0]).toMatchObject({ reviewBy: "rule", judgeClass: "trick", fakeReason: rule.why, hint: rule.hint })
    j.event(id, "review", rule)
    j.end(id, "clue", { stoppedBy: "clue" })
    const closed = reader.read(first.cursor)
    expect(closed.rows).toHaveLength(1)
    expect(closed.rows[0]).toMatchObject({ reviewBy: "rule", reason: "clue", exact: true, savedNatural: false, final: null })
    expect(JSON.stringify(closed)).not.toContain("private")
    expect(reader.read(0, id).events.some(e => e.data.includes("private-line"))).toBe(true)

    const retry = j.start(job)
    j.event(retry, "review", rule)
    j.event(retry, "review", { verdict: "nudge", class: "trick", why: "Unused alias" })
    const next = reader.read(closed.cursor)
    expect(next.rows[0].reviewBy).toBeUndefined()
    expect(next.rows[0].hint).toBeUndefined()
    expect(next.rows[0].fakeReason).toBe("Unused alias")
    j.event(retry, "review", rule)
    j.end(retry, "passed", { check: { ...check, review: { verdict: "natural", class: "supported" } } })
    const [saved] = reader.read(next.cursor).rows
    expect(saved).toMatchObject({ judgeClass: "supported", savedNatural: true })
    expect(saved.reviewBy).toBeUndefined()
    expect(saved.fakeReason).toBeUndefined()
    expect(saved.hint).toBeUndefined()
  } finally { j.db.close() }
})

test("a withdrawal replaces a saved result but preserves the compiler check and judge explanation", () => {
  const j = new Journal(":memory:")
  const reader = new Reader(j.db)
  const id = j.start(job)
  j.event(id, "check", check)
  j.event(id, "facts", { report: { state: "measured", forms: ["private"] } })
  const review = { verdict: "natural", class: "supported", why: "Matches the surrounding types" }
  j.event(id, "review", review)
  j.event(id, "integration", { seq: 3, result: { report: "first" } })
  j.end(id, "passed", { check: { ...check, review } })
  const before = reader.read()
  expect(before.rows[0]).toMatchObject({ judgeClass: "supported", savedNatural: true })
  expect(JSON.stringify(before)).not.toContain("private")
  j.event(id, "switch", { previous: 1 })
  j.event(id, "review", { correction: true, withdrawn: true, verdict: "nudge", why: "Unused alias" })
  const after = reader.read(before.cursor)
  expect(after.correction?.withdrawn).toBe(1)
  const row = after.rows[0]
  expect(row).toMatchObject({ status: "withdrawn", exact: true, savedNatural: false, final: null, reason: "Unused alias" })
  expect(row.judgeClass).toBeUndefined()
  expect(row.integration).toBeUndefined()
  expect(outcome(row)).toBe("Withdrawn")
  // Later metadata alone need not cause a new switch.
  j.event(id, "review", { correction: true, verdict: "nudge", class: "trick", why: "Unused alias", hint: "Check the getter" })
  const detail = new Reader(j.db).read(0, id)
  expect(detail.rows[0]).toMatchObject({ status: "withdrawn", judgeClass: "trick", hint: "Check the getter" })
  expect(detail.events.some(e => e.kind === "facts")).toBe(true)
  j.db.close()
})

test("the pending marker is independent of the journal and can change between polls", () => {
  const dir = mkdtempSync(join(tmpdir(), "judge-"))
  try {
    const path = join(dir, "pending")
    expect(judgePending(path)).toBe(false)
    writeFileSync(path, "")
    expect(judgePending(path)).toBe(true)
    renameSync(path, join(dir, "done"))
    expect(judgePending(path)).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("rechecks of changed patches are separate from file imports in the queue, activity and traces", () => {
  const journal = new Journal(":memory:")
  const db = journal.db
  db.run(`CREATE TABLE lead_settings(workers INTEGER);
    INSERT INTO lead_settings VALUES(4);
    CREATE TABLE lead_target(id INTEGER PRIMARY KEY, unit TEXT, symbol TEXT, note TEXT, state TEXT, job TEXT);`)
  const reader = new Reader(db)
  expect(reader.read().lead?.batches).toEqual([])
  expect(reader.read().lead?.perFile).toBeUndefined()
  db.run("ALTER TABLE lead_settings ADD COLUMN per_file INTEGER DEFAULT 3")
  expect(reader.read().lead?.perFile).toBe(3)
  const original = journal.start(job)
  journal.end(original, "passed", { check })
  journal.event(original, "switch", {})
  journal.event(original, "integration", { seq: 2, result: { reason: "review changed patch" } })
  db.run("ALTER TABLE lead_target ADD COLUMN imported TEXT")
  const file = crypto.randomUUID()
  for (const [from, state] of [[original, "waiting"], [file, "waiting"], [file, "obsolete"]])
    db.run("INSERT INTO lead_target(unit,symbol,state,imported) VALUES(?,?,?,?)",
      [job.unit, job.symbol, state, JSON.stringify({ from, patch: "PRIVATE" })])
  const pending = reader.read()
  expect(pending.lead?.waitingImports).toBe(1)
  expect(pending.lead?.batches).toMatchObject([
    { recheckOf: original, total: 1, waiting: 1 },
    { importFile: file, total: 2, waiting: 1, obsolete: 1 }
  ])
  expect(pending.lead?.queued[0].recheckOf).toBe(original)
  expect(JSON.stringify(pending.lead)).not.toContain("PRIVATE")
  const recheck = journal.start({ ...job, origin: "import", from: original })
  const imported = journal.start({ ...job, origin: "import", from: file })
  const trace = reader.read(pending.cursor, recheck)
  expect(trace.rows[0].recheckOf).toBe(original)
  expect(trace.rows[0].importFile).toBeUndefined()
  expect(reader.read(0, imported).rows[0].importFile).toBe(file)
  db.close()
})

test("the worker total includes concurrent owners using the same place, even on a trace", () => {
  const journal = new Journal(":memory:")
  const id = journal.start(job)
  const other = journal.start({ ...job, symbol: "subtract" })
  const reader = new Reader(journal.db)
  const trace = reader.read(0, id, "today", Date.now() + 100)
  expect(trace.rows).toHaveLength(1)
  expect(trace.activeCount).toBe(2)
  expect(reader.read(trace.cursor)).toMatchObject({ rows: [], activeCount: 2 })
  journal.end(other, "passed", { check })
  expect(reader.read(trace.cursor, id)).toMatchObject({ events: [], activeCount: 1 })
  journal.end(id, "passed", { check })
  expect(reader.read().activeCount).toBe(0)
  journal.db.close()
})

test("box and gateway waits clear on recovery and never survive a close", () => {
  const journal = new Journal(":memory:")
  const reader = new Reader(journal.db)
  const id = journal.start({ ...job, note: "Recheck layout" })
  const row = () => reader.read(0, id).rows[0]
  journal.event(id, "sandbox-wait", { reason: "All slots in use", retryMs: 0 })
  expect(row()).toMatchObject({ wait: "box", note: "Recheck layout" })
  journal.event(id, "container", {})
  expect(row().wait).toBeUndefined()
  journal.event(id, "retry", { attempt: 1 })
  expect(row().wait).toBe("gateway")
  journal.event(id, "message", { role: "assistant", content: [] })
  expect(row().wait).toBeUndefined()
  journal.event(id, "review-retry", { attempt: 2 })
  expect(row().wait).toBe("gateway")
  journal.event(id, "review", { verdict: "natural" })
  expect(row().wait).toBeUndefined()
  journal.event(id, "retry", { attempt: 1 })
  journal.end(id, "failed", {})
  expect(row().wait).toBeUndefined()
  journal.db.close()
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

test("Agents previews the current gate until a recording supplies the worker's actual prompt", () => {
  const [preview, , judge] = agentPrompts()
  expect(preview).toBe(workerPrompt({ accessor: true, tries: true }))
  expect(preview).toContain("independent")
  expect(preview).toContain("test_accessor")
  for (const term of ["v*=s", "v+=a", "v=s*v", "Never cast f32 to f32", "stack padding"])
    expect(preview).toContain(term)
  expect(judge).toBe(question + "\n" + inspection + "\n\nWhen the input includes facts.edits.rows[].precedents\n" + precedentGuide)
  expect(judge).toContain("impact(")
  expect(judge).toContain("untouched callers")
  expect(judge).toContain("uncertain")
  expect(judge).toContain("At most 40 inspections.")
  expect(judge).not.toContain("Ignore unrelated hunks")
  expect(preview).not.toContain("{{")
  expect(agentPrompts(system)[0]).toBe(system)
})

test("Agents keeps the prompts that the recording used across changes to current instructions", () => {
  const journal = new Journal(":memory:")
  try {
    const id = journal.start(job)
    journal.event(id, "reviewer", { model: "first", prompt: "Recorded reviewer" })
    journal.event(id, "message", { role: "system", content: "Recorded worker" })
    const reader = new Reader(journal.db)
    reader.read()
    const [worker, , reviewer] = agentPrompts(reader.workerPrompt, reader.reviewerPrompt)
    expect(worker).toBe("Recorded worker")
    expect(reviewer.startsWith("Recorded reviewer")).toBe(true)
  } finally { journal.db.close() }
})
