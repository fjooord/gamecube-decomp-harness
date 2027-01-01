import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Fiber } from "effect"
import { leadTools } from "../lead/server"
import { prepare, writerLock } from "../lead/schema"
import { enqueueImports, runContinuously } from "../lead/run"
import { recorder } from "../measure"
import { historyPath } from "../measure/history"
import { Journal } from "../store"
import { Reader } from "../view/reader"

const clean: (() => void)[] = []
afterEach(() => { while (clean.length) clean.pop()!() })
const first = { unit: "a", symbol: "alpha", source: "a.cpp" }
function setup(extra = 0) {
  const dir = mkdtempSync(join(tmpdir(), "lead-"))
  mkdirSync(join(dir, "build/gc-base"), { recursive: true })
  const journal = new Journal(join(dir, "test.sqlite"))
  const { db } = journal
  clean.push(() => { db.close(); rmSync(dir, { recursive: true }) })
  const units = ["a", "b", "c", ...Array.from({ length: extra }, (_, i) => "unit" + i)].map((name, i) => ({ name, functions: [
    { name: ["alpha", "beta", "gamma"][i] ?? name, size: "24", fuzzy_match_percent: 93 - i % 3 },
    { name: "shared", size: "4", fuzzy_match_percent: 75 }
  ] }))
  const raw = JSON.stringify({ units, measures: { total_code: String(units.length * 28), matched_code: "0", total_functions: units.length * 2 } })
  writeFileSync(join(dir, "build/gc-base/report.json"), raw)
  writeFileSync(join(dir, "objdiff.json"), JSON.stringify({
    units: units.map(({ name }) => ({ name, metadata: { source_path: name + ".cpp" } }))
  }))
  const report = new Bun.CryptoHasher("sha256").update(raw).digest("hex")
  return { dir, db, journal, report }
}

function client(db: Database) {
  const tools = leadTools(db)
  return async (name: string, args = {}) =>
    JSON.parse(await tools.find(t => t.name === name)!.execute(args, new AbortController().signal))
}

test("the next report changes the open page and retires already queued matches", async () => {
  const { db, journal, dir, report } = setup()
  prepare(db, dir)
  const call = client(db)
  const id = journal.start(first)
  journal.end(id, "nothing", {})
  expect((await call("open_targets", { limit: 1 })).targets[0].symbol).toBe("alpha")
  await call("add_targets", { names: ["beta"] })
  const history = new Database(historyPath(db))
  clean.push(() => history.close())
  const log = recorder(history, id)
  const base = { exact: 0, total: 6, matchedBytes: 0, codeBytes: 84, report, changes: [] }
  log.record(null, base)
  log.record({ ...first, job: id, patch: "x" }, {
    ...base, exact: 2, matchedBytes: 48, report: "next", changes: [
      { unit: "a", symbol: "alpha", before: 93, after: 100 },
      { unit: "b", symbol: "beta", before: 92, after: 100 },
      { unit: "c", symbol: "gamma", before: 91, after: 99 }
    ] })
  expect((await call("status")).game.today.exact).toBe(2)
  const targets = await call("open_targets", { filter: { min: 90 } })
  expect(targets.targets).toEqual([{ attempts: 0, highestEffort: null, code_errors: null, wrong: 0.1, unit: "c", symbol: "gamma", source: "c.cpp", size: 24, score: 99 }])
  const fiber = Effect.runFork(runContinuously(db, dir, 1, () => Effect.die("obsolete target started")))
  try {
    await Bun.sleep(100)
    expect(db.query("SELECT state FROM lead_target").get()).toEqual({ state: "done" })
  } finally { await Effect.runPromise(Fiber.interrupt(fiber)) }
})

test("open targets show the last checked edit per unit, even after a retry without a check", async () => {
  const { db, journal, dir } = setup()
  prepare(db, dir)
  for (const [unit, counts] of [["a", [7, 0]], ["b", [3]], ["a", []], ["c", [1, null]]] as const) {
    const id = journal.start({ unit, symbol: "shared", source: unit + ".cpp" })
    for (const code_errors_after of counts)
      journal.event(id, "check", { status: "rejected", code_errors_before: 9, code_errors_after })
    journal.end(id, "nothing", {})
  }
  const page = await client(db)("open_targets", { filter: { tried: "before" } })
  expect(page.targets.map((t: { unit: string; code_errors: number | null }) => [t.unit, t.code_errors]))
    .toEqual([["a", 0], ["b", 3], ["c", null]])
})

test("legacy jobs, notes, review nudges, usage and open requests are summarized without exporting a trace", async () => {
  const { db, journal, dir } = setup()
  const id = journal.start({ ...first, note: "Check the types." })
  journal.event(id, "initial", { score: 93 })
  journal.test(id, "narrow", "fewer loads", null, { id: "x", score: 100, ms: 2, error: null })
  journal.event(id, "review", { verdict: "nudge", why: "forced", usage: { input: 10, cacheWrite: 5, output: 1 } })
  journal.save(id, "follow_up", { subject: { entity_locator: "a" }, why: "check this" })
  journal.end(id, "clue", { stoppedBy: "clue" })
  prepare(db, dir)
  const call = client(db)
  expect((await call("open_targets", { filter: { tried: "nudged", file: "a.cpp" } })).targets[0])
    .toMatchObject({ attempts: 1, bestTest: 100, lastTry: { idea: "narrow" } })
  expect((await call("job", { id })).checks[0]).toMatchObject({ verdict: "nudge", reason: "forced" })
  expect((await call("follow_ups", { done: 1 }))[0].done).toBeNumber()
  expect((await call("status")).lastHour.tokens.newInput).toBe(15)
  await expect(call("add_targets", { names: ["alpha"], note: " check the TYPES. " })).rejects.toThrow("new note")
  await expect(call("add_targets", { names: ["shared"] })).rejects.toThrow("unit")
  await expect(call("set_workers", { workers: 129 })).rejects.toThrow("128")
  expect(await call("add_targets", { names: ["alpha"], note: "New tool shows a spill." })).toMatchObject({ added: 1 })
  const wait = call("wait", { minutes: 0.1 })
  journal.event(id, "retry", {})
  expect((await wait).reason).toBe("fault")
  expect((await call("wait", { minutes: 0.001 })).reason).toBe("timeout")
  expect((await call("remove_targets", { names: ["alpha"] })).removed).toBe(1)
})

test("an upgraded queue accepts a higher effort than every past model event", async () => {
  const { db, journal, dir } = setup()
  for (const thinking of ["xhigh", "medium"]) {
    const id = journal.start(first)
    journal.event(id, "model", { model: "claude-opus-5-6", thinking })
    journal.end(id, "nothing", {})
  }
  prepare(db, dir)
  db.run("ALTER TABLE lead_target DROP COLUMN effort; ALTER TABLE lead_settings DROP COLUMN thinking; ALTER TABLE lead_settings DROP COLUMN model")
  prepare(db, dir)
  const call = client(db)
  const page = await call("open_targets", { filter: { min_wrong: 0.4, sort: "hardest" } })
  expect(page.targets.map((t: { wrong: number }) => t.wrong)).toEqual([0.5, 0.5, 0.4])
  expect(page.targets[2]).toMatchObject({ symbol: "alpha", highestEffort: "xhigh" })
  const names = ["alpha"]
  await expect(call("add_targets", { names, effort: "xhigh" })).rejects.toThrow("new note")
  db.run("UPDATE lead_settings SET model='gpt-6.3-astra'")
  await expect(call("add_targets", { names, effort: "max" })).rejects.toThrow("Codex")
  db.run("UPDATE lead_settings SET model='claude-opus-5-6', thinking='medium'")
  await call("add_targets", { names, effort: "max", budget_minutes: 60 })
  await call("add_targets", { names: ["beta"] })
  expect(new Reader(db).read().lead?.queued.map(t => t.effort)).toEqual(["max", "medium"])
  const seen: unknown[] = []
  const fiber = Effect.runFork(runContinuously(db, dir, 2, job => Effect.sync(() => {
    seen.push([job.symbol, job.effort, job.budget_minutes])
    journal.end(journal.start(job), "nothing", {})
  })))
  try {
    for (let i = 0; i < 100 && seen.length < 2; i++) await Bun.sleep(10)
    expect(seen).toEqual([["alpha", "max", 60], ["beta", undefined, undefined]])
  } finally { await Effect.runPromise(Fiber.interrupt(fiber)) }
})

test("only a target note allows 3000 characters and the viewer keeps it intact", async () => {
  const { db, journal, dir } = setup()
  prepare(db, dir)
  const call = client(db)
  const note = "x".repeat(2996) + "tail"
  await expect(call("add_targets", { names: ["alpha"], note: note + "!" })).rejects.toThrow("Check add_targets")
  await expect(call("add_targets", { names: ["x".repeat(1001)] })).rejects.toThrow("Check add_targets")
  await call("add_targets", { names: ["alpha"], note })
  const reader = new Reader(db)
  expect(reader.read().lead?.queued[0].note).toBe(note)
  const id = journal.start({ ...first, note })
  expect(reader.read().rows[0].note).toBe(note)
  expect((await call("job", { id })).note).toBe(note)
  expect(journal.history({ ...first, note })[0]).toEqual({ leadNote: note })
})

test("an idle engine takes added work, honors zero, stops one job and preserves the viewer's slot data", async () => {
  const { db, journal, dir } = setup()
  prepare(db, dir)
  const call = client(db)
  const fiber = Effect.runFork(runContinuously(db, dir, 0, (target, _, place, waiting, places) => Effect.gen(function* () {
    const id = journal.start({ ...target, place, places, waiting })
    yield* Effect.never.pipe(Effect.ensuring(Effect.sync(() => journal.end(id, "interrupted", {}))))
  })))
  try {
    await call("add_targets", { filter: { tried: "never" }, count: 6 })
    await Bun.sleep(300)
    expect(await call("status")).toMatchObject({ busy: 0, waiting: 6 })
    await call("set_workers", { workers: 2 })
    await Bun.sleep(300)
    const s = await call("status")
    expect(s).toMatchObject({ busy: 2, waiting: 4, free: 0 })
    expect(new Reader(db).read()).toMatchObject({ waiting: 4, places: 2 })
    await call("set_workers", { workers: 1 })
    await call("stop_job", { id: s.running[0].id })
    await Bun.sleep(500)
    expect(await call("status")).toMatchObject({ busy: 1, waiting: 4 })
  } finally { await Effect.runPromise(Fiber.interrupt(fiber)) }
})

test("model lanes assign tagged and untagged targets within their capacities", async () => {
  const { db, journal, dir } = setup()
  prepare(db, dir)
  const call = client(db)
  expect(await call("set_lanes", { lanes: [
    { model: "gpt-6.3-astra", workers: 30, effort: "high" },
    { model: "claude-opus-5-6", workers: 20, effort: "xhigh" }
  ] })).toMatchObject({ workers: 50 })
  await call("add_targets", { names: ["alpha"], model: "claude-opus-5-6" })
  await call("add_targets", { names: ["beta"] })
  const seen: unknown[] = []
  const fiber = Effect.runFork(runContinuously(db, dir, undefined, job => Effect.sync(() => {
    seen.push([job.symbol, job.model, job.effort])
    journal.end(journal.start(job), "nothing", {})
  })))
  try {
    for (let i = 0; i < 100 && seen.length < 2; i++) await Bun.sleep(10)
    expect(seen).toEqual([
      ["alpha", "claude-opus-5-6", "xhigh"],
      ["beta", "gpt-6.3-astra", "high"]
    ])
    expect(db.query("SELECT model,effort FROM lead_target WHERE symbol='beta'").get()).toEqual({ model: "gpt-6.3-astra", effort: "high" })
  } finally { await Effect.runPromise(Fiber.interrupt(fiber)) }
})

test("a job can close while another process writes, and a job that stays open does not stop the pool", async () => {
  const { db, journal, dir } = setup()
  prepare(db, dir)
  const id = journal.start(first)
  const other = new Database(db.filename, { strict: true })
  other.run("PRAGMA busy_timeout=0; CREATE TABLE elsewhere (n INTEGER)")
  // Write from a second connection between the first read and the first write of end().
  const query = db.query.bind(db)
  let raced = 0
  db.query = ((sql: string) => {
    const statement = query(sql)
    if (!db.inTransaction || !sql.includes("review-pending")) return statement
    return { get: (...args: never[]) => {
      const row = statement.get(...args)
      raced++
      try { other.run("INSERT INTO elsewhere VALUES (1)") } catch {}
      return row
    } }
  }) as typeof db.query
  journal.end(id, "nothing", {})
  db.query = query as typeof db.query
  other.close()
  expect(raced).toBe(1)
  expect(db.query("SELECT status FROM job WHERE id=?").get(id)).toEqual({ status: "nothing" })

  const call = client(db)
  const fiber = Effect.runFork(runContinuously(db, dir, 1, (target, _, place, waiting, places) => Effect.gen(function* () {
    const job = journal.start({ ...target, place, places, waiting })
    if (target.symbol !== lost) return yield* Effect.never.pipe(
      Effect.ensuring(Effect.sync(() => journal.end(job, "interrupted", {}))))
  })))
  const lost = first.symbol
  try {
    await call("add_targets", { names: [first.symbol], note: "It never closes its job." })
    await Bun.sleep(700)
    expect(await call("status")).toMatchObject({ busy: 0, waiting: 0 })
    expect(db.query("SELECT status FROM job ORDER BY rowid DESC LIMIT 1").get()).toEqual({ status: "failed" })
    await call("add_targets", { filter: { tried: "never" }, count: 1 })
    await Bun.sleep(500)
    expect(await call("status")).toMatchObject({ busy: 1 })
  } finally { await Effect.runPromise(Fiber.interrupt(fiber)) }
})

test("the lead can share a file, drain it and keep the cap across restart on an upgraded journal", async () => {
  const { db, dir, journal } = setup()
  // Two units share one source. They may also have the same local symbol.
  writeFileSync(join(dir, "objdiff.json"), JSON.stringify({ units: ["a", "b", "c"].map(name =>
    ({ name, metadata: { source_path: name === "c" ? "c.cpp" : "a.cpp" } })) }))
  prepare(db, dir)
  db.run(`DROP INDEX lead_active;
    CREATE UNIQUE INDEX lead_file ON lead_target(source) WHERE state='active';
    ALTER TABLE lead_settings DROP COLUMN per_file`)
  const previous = client(db)
  await previous("set_workers", { workers: 0 })
  expect((await previous("status")).per_file).toBe(1)
  prepare(db, dir)
  const call = client(db)
  expect((await call("status")).per_file).toBe(1)
  for (const per_file of [0, 1.5, 4])
    await expect(call("set_workers", { workers: 5, per_file })).rejects.toThrow("per_file")
  await call("add_targets", { names: ["alpha", { unit: "a", symbol: "shared" }, "beta",
    { unit: "b", symbol: "shared" }, "gamma"] })
  const active = () => db.query<{ id: string; symbol: string }, []>(
    "SELECT id,symbol FROM job WHERE ended IS NULL ORDER BY rowid").all()
  async function check(expected: string[]) {
    for (let n = 0; n < 100 && active().length !== expected.length; n++) await Bun.sleep(20)
    expect(active().map(row => row.symbol)).toEqual(expected)
  }
  const fiber = Effect.runFork(runContinuously(db, dir, 5, job => Effect.gen(function* () {
    const id = journal.start(job)
    yield* Effect.never.pipe(Effect.ensuring(Effect.sync(() => journal.end(id, "interrupted", {}))))
  })))
  try {
    await check(["alpha", "gamma"])
    await call("set_workers", { workers: 5, per_file: 2 })
    await check(["alpha", "gamma", "shared"])
    await call("set_workers", { workers: 5, per_file: 3 })
    await check(["alpha", "gamma", "shared", "beta"])
    await call("set_workers", { workers: 5, per_file: 1 })
    await call("stop_job", { id: active()[0].id })
    await check(["gamma", "shared", "beta"])
    expect((await call("status")).waiting).toBe(1)
    await call("set_workers", { workers: 5, per_file: 3 })
    await check(["gamma", "shared", "beta", "shared"])
    await call("set_workers", { workers: 0 })
  } finally { await Effect.runPromise(Fiber.interrupt(fiber)) }
  prepare(db, dir)
  expect(await call("status")).toMatchObject({ workers: 0, per_file: 3 })
})

test("settled imports, then other imports, outrank idle files up to the four import slots", async () => {
  const { db, dir } = setup(2)
  prepare(db, dir)
  await client(db)("set_workers", { workers: 5, per_file: 2 })
  db.run("UPDATE lead_settings SET scripted=1")
  function add(unit: string, symbol: string, patch?: string, settledJob?: string) {
    db.run("INSERT INTO lead_target(unit,symbol,source,imported) VALUES(?,?,?,?)", [unit, symbol, unit + ".cpp",
      patch ? JSON.stringify({ patch, note: "import", from: "patches.json", settledJob }) : null])
  }
  add("c", "gamma")
  add("b", "beta", "ordinary")
  add("a", "alpha", "audit one", "one")
  add("a", "shared", "audit two", "two")
  add("b", "shared", "busy")
  add("unit0", "unit0", "idle")
  const order: string[] = []
  const fiber = Effect.runFork(runContinuously(db, dir, undefined, job => Effect.gen(function* () {
    order.push(job.imported?.patch ?? "normal")
    yield* Effect.never
  }), true))
  try {
    for (let n = 0; n < 100 && order.length < 5; n++) await Bun.sleep(20)
    expect(order).toEqual(["audit one", "audit two", "ordinary", "idle", "normal"])
  } finally { await Effect.runPromise(Fiber.interrupt(fiber)) }
})

test("imports and a normal job for one function never overlap at the highest file limit", async () => {
  const { db, dir, journal } = setup()
  prepare(db, dir)
  const call = client(db)
  await call("set_workers", { workers: 3, per_file: 3 })
  db.run("UPDATE lead_settings SET scripted=1")
  await call("add_targets", { names: ["alpha"] })
  for (const patch of ["first", "second"]) db.run(
    "INSERT INTO lead_target(unit,symbol,source,imported) VALUES('a','alpha','a.cpp',?)",
    [JSON.stringify({ patch, note: "import", from: "patches.json" })])
  let running = 0, peak = 0
  const order: string[] = []
  const fiber = Effect.runFork(runContinuously(db, dir, undefined, job => Effect.gen(function* () {
    const id = journal.start(job)
    order.push(job.imported?.patch ?? "normal")
    peak = Math.max(peak, ++running)
    yield* Effect.sleep(25)
    running--
    journal.end(id, "nothing", {})
  }), true))
  try {
    for (let n = 0; n < 100 && (order.length < 3 || running); n++) await Bun.sleep(20)
    expect(order).toEqual(["first", "second", "normal"])
    expect(peak).toBe(1)
  } finally { await Effect.runPromise(Fiber.interrupt(fiber)) }
})

test("a refused build wakes the lead without publishing the declined scores", async () => {
  const { db, journal, dir, report } = setup()
  prepare(db, dir)
  const id = journal.start(first)
  journal.end(id, "passed", { check: { status: "passed", score_after: 98 } })
  const history = new Database(historyPath(db))
  clean.push(() => history.close())
  const log = recorder(history, id)
  log.record(null, { report, exact: 0, total: 6, matchedBytes: 0, codeBytes: 84, changes: [] })
  const call = client(db)
  const { cursor } = await call("status")
  log.record({ ...first, job: id, patch: "x" }, { reason: "made others worse",
    declines: [{ unit: "a", symbol: "alpha", before: 93, after: 91 }] })
  expect(await call("wait", { cursor })).toMatchObject({ reason: "fault" })
  expect((await call("open_targets", { filter: { tried: "before" } })).targets[0])
    .toMatchObject({ score: 93, bestSaved: 98 })
  expect((await call("status")).lastHour.refused).toBe(1)
})

test("a different baseline cannot silently serve stale functions", async () => {
  const { db, journal, dir } = setup()
  prepare(db, dir)
  const id = journal.start(first)
  const history = new Database(historyPath(db))
  clean.push(() => history.close())
  recorder(history, id).record(null, { report: "wrong", exact: 0, total: 6, matchedBytes: 0, codeBytes: 84, changes: [] })
  const call = client(db)
  await expect(call("open_targets")).rejects.toThrow("game and build history")
  await expect(call("add_targets", { names: ["beta"] })).rejects.toThrow("game and build history")
})

test("128 workers can journal while a second connection controls the queue", async () => {
  const { db, dir, journal } = setup(125)
  prepare(db, dir)
  const lead = new Database(db.filename, { readwrite: true, strict: true })
  clean.push(() => lead.close())
  const call = client(lead)
  expect(await call("add_targets", { count: 128, filter: { min: 90 } })).toEqual({ added: 128 })
  let closing = 0, concurrent = 0
  const fiber = Effect.runFork(runContinuously(db, dir, 128, (target, _, place, waiting, places) => Effect.gen(function* () {
    const id = journal.start({ ...target, place, places, waiting })
    journal.event(id, "message", { role: "assistant", usage: { input: 1, output: 2 } }, 3)
    yield* Effect.never.pipe(Effect.ensuring(Effect.gen(function* () {
      concurrent = Math.max(concurrent, ++closing)
      yield* Effect.sleep(20)
      closing--
      journal.end(id, "interrupted", {})
    })))
  })))
  try {
    for (let n = 0; n < 50 && (await call("status")).busy < 128; n++) await Bun.sleep(20)
    expect(await call("status", { offset: 120 })).toMatchObject({ busy: 128, waiting: 0, next: null,
      lastHour: { tokens: { newInput: 128, output: 256 } } })
    await call("set_workers", { workers: 0 })
    expect(await call("add_targets", { count: 20, filter: { max: 80 } })).toEqual({ added: 20 })
    expect(await call("status")).toMatchObject({ busy: 128, waiting: 20, free: 0 })
    expect(lead.query(`SELECT count(distinct data->>'$.place') slots,
      sum((data->>'$.places')!=128) wrong FROM event WHERE kind='start'`).get()).toEqual({ slots: 128, wrong: 0 })
  } finally { await Effect.runPromise(Fiber.interrupt(fiber)) }
  expect(concurrent).toBe(128)
  expect(closing).toBe(0)
})

test("a symlink uses the same engine lock and combined report", async () => {
  const { db, dir } = setup()
  const link = join(dir, "alias.sqlite")
  symlinkSync(db.filename, link)
  const alias = new Journal(link)
  clean.push(() => alias.db.close())
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    yield* writerLock(db)
    const second = yield* Effect.exit(writerLock(alias.db))
    expect(second._tag).toBe("Failure")
  })))
  expect(historyPath(alias.db)).toBe(historyPath(db))
})

test("restart recovers a former owner's job even when the PID is live", async () => {
  const { db, dir, journal } = setup()
  prepare(db, dir)
  const call = client(db)
  await call("add_targets", { names: ["alpha"], effort: "max" })
  db.run("UPDATE lead_target SET state='active'")
  const id = journal.start({ ...first, targetId: 1 })
  journal.accept(id, { status: "passed", score_after: 96 })
  db.run("UPDATE lead_settings SET owner=?,owner_start='previous-start'", [process.pid])
  journal.recover(() => true)
  expect((await call("status")).online).toBe(false)
  const fiber = Effect.runFork(Effect.scoped(Effect.gen(function* () {
    yield* writerLock(db)
    yield* runContinuously(db, dir, 0, () => Effect.void)
  })))
  try {
    await Bun.sleep(80)
    expect(await call("status")).toMatchObject({ busy: 0, waiting: 1 })
    expect(await call("job", { id })).toMatchObject({ status: "interrupted", savedScore: 96, ended: expect.any(Number) })
    expect(db.query("SELECT state,job,effort FROM lead_target").get()).toEqual({ state: "waiting", job: null, effort: "max" })
  } finally { await Effect.runPromise(Fiber.interrupt(fiber)) }
})

test.skipIf(process.platform !== "linux")("online imports use the owner's queue and cannot change review mode", async () => {
  const { db, dir, journal } = setup()
  prepare(db, dir)
  const imported = { patch: "external change", note: "claimed gain", from: "changes.json" }
  const pending = [{ ...first, imported }]
  expect(enqueueImports(db, pending, true)).toBe(false)
  const seen: unknown[] = []
  const fiber = Effect.runFork(runContinuously(db, dir, 1, job => Effect.sync(() => {
    seen.push(job.imported)
    journal.end(journal.start(job), "nothing", {})
  }), true))
  try {
    const leads = client(db)
    for (let n = 0; n < 100 && !(await leads("status")).online; n++) await Bun.sleep(10)
    expect(() => enqueueImports(db, pending, false)).toThrow("--fake")
    const second = { ...imported, patch: "a different change" }
    await leads("add_targets", { names: ["alpha"] })
    expect(enqueueImports(db, [...pending, ...pending, { ...first, imported: second }], true)).toEqual({ added: 2 })
    for (let n = 0; n < 100 && seen.length < 3; n++) await Bun.sleep(20)
    expect(seen).toEqual([imported, second, undefined])
  } finally { await Effect.runPromise(Fiber.interrupt(fiber)) }
})

test("wait expires after a backward wall clock jump", async () => {
  const { db, dir } = setup()
  prepare(db, dir)
  await client(db)("add_targets", { names: ["alpha"] })
  const clock = Date.now
  const controller = new AbortController()
  const wait = leadTools(db).find(t => t.name === "wait")!
  const pending = wait.execute({ minutes: 0.001 }, controller.signal)
  try {
    Date.now = () => clock() - 3600000
    const result = await Promise.race([pending, Bun.sleep(350).then(() => "{}")])
    expect(JSON.parse(result).reason).toBe("timeout")
  } finally {
    Date.now = clock
    controller.abort()
    await pending.catch(() => {})
  }
})

test("a live reader sees adds and removes without a new start event", async () => {
  const { db, dir, journal } = setup()
  const reader = new Reader(db)
  prepare(db, dir)
  const call = client(db)
  await call("add_targets", { names: ["alpha", "beta"], note: "Compare layouts." })
  expect(reader.read().waiting).toBe(2)
  journal.start({ unit: "c", symbol: "gamma", source: "c.cpp", waiting: 2 })
  const { cursor } = reader.read()
  await call("remove_targets", { names: ["alpha"] })
  await call("set_workers", { workers: 100 })
  const next = reader.read(cursor)
  expect(next).toMatchObject({ cursor, waiting: 1, lead: { workers: 100, waiting: 1 } })
  expect(next.lead?.queued.map(t => t.symbol)).toEqual(["beta"])
  expect(next.lead?.latest.map(t => [t.symbol, t.state, t.note])).toEqual([
    ["beta", "waiting", "Compare layouts."], ["alpha", "removed", "Compare layouts."]
  ])
  expect(new Reader(db, true).read().lead).toBeUndefined()
  expect(new Reader(db, true).read().waiting).toBe(2)
})

test("wrong job ids point to real ids and status describes approximate tokens", async () => {
  const { db, dir } = setup()
  prepare(db, dir)
  await expect(client(db)("job", { id: "alpha" })).rejects.toThrow("status.running")
  expect(leadTools(db).find(t => t.name === "status")!.description).toContain("about")
})

test("the lead counts only published search matches, including one interrupted after admission", async () => {
  const { db, journal, dir } = setup()
  prepare(db, dir)
  const id = journal.start(first)
  journal.accept(id, { status: "passed", score_after: 100, origin: "search", integrated: "revision" })
  journal.recover(() => false)
  const next = journal.start(first)
  journal.end(next, "clue", { check: { status: "rejected", score_after: 100, origin: "search" } })
  const call = client(db)
  expect((await call("status")).lastHour.scores.search).toBe(1)
  expect((await call("job", { id })).origin).toBe("search")
  expect(journal.searchCount()).toBe(1)
  expect(journal.status().find(row => row.id === id)).toMatchObject({ origin: "search" })
})

test("switch conflicts and regressions get one retry with the old patch and no duplicate reservations", async () => {
  const { db, journal, dir, report } = setup(3)
  prepare(db, dir)
  const work = ["a", "b", "c", "unit0", "unit1", "unit2"].map((unit, i) => {
    const target = { unit, symbol: ["alpha", "beta", "gamma"][i] ?? unit, source: unit + ".cpp" }
    const job = journal.start(target)
    journal.event(job, "model", { thinking: "xhigh" })
    journal.end(job, "passed", { check: { status: "passed", score_after: 100, patch: "+old " + unit } })
    return { job, ...target }
  })
  journal.event(work[0].job, "switch", {})
  for (const [i, row] of work.entries())
    journal.event(row.job, "integration", { result: { reason: i === 1 ? "made others worse" : i === 2 ? "duplicate" : "conflict" } })
  const later = journal.start(work[3])
  journal.end(later, "nothing", {})
  db.run("INSERT INTO lead_target(unit,symbol,source) VALUES ('unit1','unit1','unit1.cpp')")
  const history = new Database(historyPath(db))
  clean.push(() => history.close())
  const log = recorder(history, work[0].job)
  const base = { exact: 0, total: 12, matchedBytes: 0, codeBytes: 168, changes: [], report }
  log.record(null, base)
  log.record({ ...work[5], patch: "solved" }, { ...base, exact: 1, report: "next",
    changes: [{ unit: "unit2", symbol: "unit2", before: 91, after: 100 }] })
  const started: string[] = []
  for (const workers of [0, 3, 0]) {
    const fiber = Effect.runFork(runContinuously(db, dir, workers, job => Effect.sync(() => {
      if (job.retryOf) {
        expect(job.effort).toBe("xhigh")
        expect(journal.history(job)).toContainEqual({ unappliedPatch: "+old " + job.unit })
        started.push(job.unit)
      }
      journal.end(journal.start(job), "nothing", {})
    })))
    try {
      const ready = () => db.query(`SELECT 1 FROM lead_settings WHERE owner=? AND workers=?
        AND (?=0 OR (SELECT count(*) FROM lead_target WHERE state='done')=3)`).get(process.pid, workers, workers)
      for (let i = 0; i < 100 && !ready(); i++)
        await Bun.sleep(20)
      expect(ready()).toBeTruthy()
      expect(db.query("SELECT count(*) n FROM lead_target").get()).toEqual({ n: 3 })
    } finally { await Effect.runPromise(Fiber.interrupt(fiber)) }
  }
  expect(started.sort()).toEqual(["a", "b"])
})

test("audited tricks and dependent failures wait for an explicit retry, keep the hint, then stay removed", async () => {
  const { db, journal, dir } = setup()
  prepare(db, dir)
  const call = client(db)
  const a = journal.start(first)
  const b = journal.start({ unit: "b", symbol: "beta", source: "b.cpp" })
  const review = { class: "trick", evidence: "Duplicate alias", hint: "Check the field", verdict: "nudge", why: "Forced" }
  journal.end(a, "clue", { check: { review, patch: "+old" } })
  journal.end(b, "rejected", {})
  journal.event(a, "switch", {})
  journal.event(a, "review", { ...review, correction: true, withdrawn: true })
  journal.event(b, "integration", { audit: true, result: { reason: "conflict" } })
  const start = async (requeue: boolean, count: number) => {
    const fiber = Effect.runFork(runContinuously(db, dir, 0, () => Effect.die("Unexpected worker"), false, requeue))
    try {
      for (let i = 0; i < 100 && !db.query("SELECT 1 FROM lead_settings WHERE owner=?").get(process.pid); i++)
        await Bun.sleep(20)
      expect(db.query("SELECT owner FROM lead_settings").get()).toEqual({ owner: process.pid })
      const status = await call("status")
      expect(status.waiting).toBe(count)
      expect(status.lastHour.classes).toEqual([{ class: "trick", jobs: 1 }])
      expect(status.latest.find((row: { id: string }) => row.id === a).class).toBe("trick")
      expect((await call("job", { id: a })).checks[0]).toMatchObject({ class: "trick", evidence: review.evidence, hint: review.hint })
    } finally { await Effect.runPromise(Fiber.interrupt(fiber)) }
  }
  await start(false, 0)
  db.run(`INSERT INTO lead_target(unit,symbol,source,imported) VALUES ('a','alpha','a.cpp','{"from":"old"}')`)
  await start(true, 3)
  expect(db.query<{ note: string }, [string]>("SELECT note FROM lead_target WHERE retry_of=?").get(a)?.note)
    .toContain("Forced Check the field")
  await call("remove_targets", { names: ["alpha", "beta"] })
  await start(true, 0)
})

test("settling a hold retires a waiting worker but keeps another import for that function", async () => {
  for (const decision of ["accept", "refuse"]) {
    const { db, journal, dir } = setup()
    prepare(db, dir)
    const id = journal.start(first)
    journal.event(id, "review", { verdict: "held", patch: "held edit" })
    journal.end(id, "held", {})
    const imported = JSON.stringify({ patch: "independent edit", note: "retry", from: "changes.json" })
    for (const item of [null, imported])
      db.run("INSERT INTO lead_target(unit,symbol,source,imported) VALUES(?,?,?,?)", [first.unit, first.symbol, first.source, item])
    await client(db)("settle_held", { id, decision, reason: "Reviewed the held edit" })
    expect(db.query("SELECT state,imported FROM lead_target ORDER BY id LIMIT 2").all()).toEqual([
      { state: "obsolete", imported: null }, { state: "waiting", imported }
    ])
  }
})

test("held targets stay closed until an audit refusal leaves its reason in worker history", async () => {
  const { db, journal, dir } = setup()
  prepare(db, dir)
  const call = client(db)
  const id = journal.start(first)
  journal.event(id, "review", { verdict: "held", first: { why: "yes" }, second: { why: "no" }, patch: "patch" })
  journal.end(id, "held", {})
  expect((await call("status")).held).toBe(1)
  expect((await call("held")).items).toMatchObject([{ job: id, patch: "patch" }])
  expect((await call("open_targets")).targets.some((x: {symbol: string}) => x.symbol === first.symbol)).toBe(false)
  expect((await call("add_targets", { names: ["alpha"], note: "new" })).added).toBe(0)
  await call("settle_held", { id, decision: "refuse", reason: "Unneeded cast" })
  expect((await call("status")).held).toBe(0)
  expect(journal.history(first)).toMatchObject([{ clue: { why: "Unneeded cast" } }])
  expect((await call("add_targets", { names: ["alpha"], note: "new" })).added).toBe(1)
  await expect(call("settle_held", { id, decision: "accept", reason: "stale" })).rejects.toThrow("not held")
})
