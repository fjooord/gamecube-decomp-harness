import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { candidates, recorder } from "../measure"
import { entries, historyPath, readBuilds, type Entry, type Measurement } from "../measure/history"
import { progress } from "../measure/progress"
import { annotate, summarize } from "../measure/origin"
import { Journal } from "../store"
import { Reader } from "../view/reader"

const target = { symbol: "add", unit: "demo", source: "src/demo.c" }
const saved = { status: "passed", score_after: 100, review: { verdict: "natural" }, patch: "patch" }
const base: Measurement = { report: "initial", exact: 10, total: 20, matchedBytes: 200, codeBytes: 400, changes: [] }
const candidate = { ...target, job: "id", patch: "diff" }

test("only exact or published natural checks can restore a build, including failed write-ups", () => {
  const j = new Journal(":memory:")
  for (const check of [{ ...saved, review: null }, { ...saved, status: "rejected" },
    { ...saved, score_after: 99 }, { ...saved, score_after: 99, code_gain: true, fresh: true },
    { ...saved, score_after: 99, code_gain: true, integrated: "unconfirmed" }, { ...saved, patch: "" }, { ...saved, review: { verdict: "unsure" } },
    { ...saved, review: { verdict: "nudge" } }]) {
    const id = j.start(target)
    j.event(id, "review", { verdict: "natural" })
    j.end(id, "passed", { check })
  }
  const one = j.start(target)
  j.end(one, "passed", { check: saved })
  const two = j.start(target)
  j.accept(two, saved)
  const at = j.db.query<{ n: number }, []>("SELECT max(rowid) n FROM event").get()!.n
  expect(candidates(j.db).map(c => c.job)).toEqual([one])
  j.end(two, "interrupted", {})
  expect(candidates(j.db, at)).toEqual([{ job: two, unit: target.unit, symbol: target.symbol, patch: saved.patch, codeRight: null, codeGain: null }])
  j.db.close()
})

test("same patch or target is a duplicate only after a successful build", () => {
  const db = new Database(":memory:")
  const log = recorder(db, "first")
  log.record(null, base)
  log.record(candidate, { reason: "conflict" })
  const retry = { ...candidate, job: "retry" }
  expect(log.duplicate(retry)).toBe(false)
  log.record(retry, base)
  expect(log.duplicate({ ...retry, patch: "other" })).toBe(true)
  expect(log.duplicate({ ...retry, unit: "other" })).toBe(true)
  expect(log.duplicate({ ...retry, unit: "other", patch: "other" })).toBe(false)
  expect(recorder(db, "first").seen(retry)).toBe(true)
  expect(entries(db, "first", 2)).toHaveLength(1)
  expect(() => entries(db, "elsewhere")).toThrow("different journal")
  db.close()
})

test("undoing a match reopens the function and the identical patch after restart too", () => {
  const db = new Database(":memory:")
  try {
    const log = recorder(db, "first")
    const repair = { ...candidate, job: "repair", symbol: "other", patch: "reverse the edit" }
    const match = { unit: candidate.unit, symbol: candidate.symbol, before: 99, after: 100 }
    log.record(candidate, { ...base, changes: [match] })
    expect(log.duplicate(candidate)).toBe(true)
    log.record(repair, { ...base, repair: true, changes: [{ ...match, before: 100, after: 99 }] })
    const restored = recorder(db, "first")
    for (const { job, result } of restored.saved)
      if ("report" in result) restored.remember(job === candidate.job ? candidate : repair, result)
    for (const current of [log, restored]) {
      expect(current.duplicate({ ...candidate, job: "retry" })).toBe(false)
      expect(current.duplicate({ ...candidate, patch: "another fix" })).toBe(false)
      expect(current.duplicate(repair)).toBe(true)
    }
  } finally { db.close() }
})

test("examples from the shared tree carry only changes at the worker's pinned commit", () => {
  const db = new Database(":memory:")
  try {
    const log = recorder(db, "first")
    log.record(null, base)
    const patch = "+++ b/include/value.hpp\n+++ b/src/demo.cpp\n"
    const change = { unit: "demo", symbol: "getValue", before: 90, after: 100 }
    log.record({ ...candidate, patch }, { ...base, revision: "one", changes: [change] })
    log.record({ ...candidate, patch }, { reason: "conflict" })
    log.record({ ...candidate, patch }, { ...base, revision: "two", changes: [{ ...change, symbol: "newer" }] })
    const source = "/work/build/gc-base/src/demo.cpp"
    expect(log.changes.describe("base", source, "")).toBeUndefined()
    expect(log.changes.describe("one", "src/old.cpp", "")).toBeUndefined()
    const original = "/work/build/gc-base/people/src/demo.cpp"
    expect(log.changes.describe("one", original, "src/demo.cpp:5")).toBeUndefined()
    expect(log.changes.describe("one", ".", original + ":5:getValue()")).toBeUndefined()
    expect(log.changes.describe("one", ".", "build/gc-base/people/include/value.hpp:3")).toBeUndefined()
    expect(log.changes.describe("one", source, "")?.files[0].functions).toEqual(["demo / getValue"])
    expect(log.changes.describe("two", "./src/demo.cpp", "")?.files[0].functions).toEqual(["demo / getValue", "demo / newer"])
    for (const text of ["Check include/value.hpp:3", "./src/demo.cpp:5:getValue()"]) {
      const output = annotate("read", text, log.changes.describe("one", "", text))
      expect(output).toContain("made in this run cannot serve as independent evidence")
      expect(output).toContain("getValue")
      expect(output).not.toContain("newer")
    }
  } finally { db.close() }
})

test("popular headers get one short worker label and a separate prioritized judge list", () => {
  const file = "include/common.hpp", seen = new Set<string>()
  const functions = Array.from({ length: 200 }, (_, i) => "demo / getValue" + i + "__8TemplateCFv")
  const origin = { notice: "", files: [{ file, functions }] }
  const text = "line 1\nline 2"
  for (const name of ["glob", "draft", "why"]) expect(annotate(name, text, origin, seen)).toBe(text)
  const result = annotate("read", text, origin, seen)
  expect(result.startsWith(text)).toBe(true)
  expect(result.length - text.length).toBeLessThanOrEqual(600)
  expect(JSON.parse(result.slice(text.length)).files[0]).toMatchObject({ file, omitted: 192 })
  for (const name of ["read", "grep", "diff", "draft", "why"])
    expect(annotate(name, text, origin, seen)).toBe(text)
  const judge = summarize(origin, "Check getValue199()")!
  expect(judge.files[0].functions[0]).toBe("getValue199__8TemplateCFv")
  expect(judge.files[0].omitted).toBe(200 - judge.files[0].functions.length)
  expect(JSON.stringify({ madeInThisRun: judge }).length).toBeLessThanOrEqual(2500)
})

test("a live viewer discovers measurements without worker events or leaking patches", () => {
  const dir = mkdtempSync(join(tmpdir(), "engine-history-"))
  const j = new Journal(join(dir, "run.db"))
  try {
    const first = j.start(target)
    expect(readBuilds(j.db, 0).state).toBe("missing")
    const db = new Database(historyPath(j.db), { create: true })
    const log = recorder(db, first)
    log.record(null, base)
    expect(readBuilds(j.db, 0).builds).toHaveLength(1)
    log.record({ ...candidate, patch: "private patch" }, {
      reason: "made others worse", declines: [{ unit: "other", symbol: "same", before: 80, after: 79 }]
    })
    const added = readBuilds(j.db, 1)
    expect(added.builds).toHaveLength(1)
    expect(added.builds[0].result).toMatchObject({ reason: "made others worse", declines: [{ after: 79 }] })
    expect(progress(readBuilds(j.db, 0).builds, 0)?.latest.seq).toBe(1)
    expect(JSON.stringify(added)).not.toContain("private patch")
    db.close()
    expect(readBuilds(j.db, 0).builds).toHaveLength(2)
    const changed = new Database(historyPath(j.db))
    changed.run("UPDATE build SET result='invalid'")
    expect(readBuilds(j.db, 0).state).toBe("unavailable")
    changed.run("UPDATE build SET journal='unrelated'")
    expect(readBuilds(j.db, 2).state).toBe("unavailable")
    changed.close()
  } finally {
    j.db.close()
    rmSync(dir, { recursive: true })
  }
})

test("a partial rebuild never looks like a large loss and the old total stays available", () => {
  const dir = mkdtempSync(join(tmpdir(), "viewer-switch-"))
  const j = new Journal(join(dir, "run.db"))
  const first = j.start(target)
  const db = new Database(historyPath(j.db), { create: true })
  try {
    const log = recorder(db, first)
    log.record(null, base)
    log.record(candidate, { ...base, exact: 73 })
    expect(readBuilds(j.db, 0, undefined, 2).state).toBe("unavailable")
    db.run("CREATE TABLE before_switch AS SELECT * FROM build; DELETE FROM build WHERE seq>1")
    expect(readBuilds(j.db, 0, undefined, 2).state).toBe("unavailable")
    recorder(db, first).record(candidate, { ...base, exact: 59 })
    expect(readBuilds(j.db, 2, undefined, 2)).toMatchObject({ state: "ok", beforeCorrection: 73, builds: [] })
  } finally {
    db.close()
    j.db.close()
    rmSync(dir, { recursive: true })
  }
})

test("recorded builds follow the replay clock, including after a rewind", () => {
  const dir = mkdtempSync(join(tmpdir(), "engine-replay-"))
  const path = join(dir, "recording.db"), output = join(dir, "replay.db")
  const replay = (...args: string[]) => Bun.spawnSync([
    "python3", join(import.meta.dir, "../view/replay.py"), path, output, "--speed", "1000", "--builds", ...args
  ])
  try {
    const journal = new Journal(path)
    const first = journal.start(target)
    journal.end(first, "passed", { check: saved })
    journal.db.run("UPDATE job SET started=5, ended=20")
    journal.db.run("UPDATE event SET at=5, data=json_set(data,'$.afterRun',json('true')) WHERE kind='start'")
    journal.db.run("UPDATE event SET at=20 WHERE kind='closed'")
    const builds = new Database(historyPath(journal.db), { create: true })
    const log = recorder(builds, first)
    log.record(null, base)
    log.record({ ...candidate, job: first }, { ...base, exact: 11 })
    log.record({ ...candidate, job: "retry" }, { reason: "duplicate" })
    // A later decision cannot go out before the report it depends on.
    builds.run("UPDATE build SET at=CASE seq WHEN 1 THEN 10 WHEN 2 THEN 40 ELSE 30 END")
    builds.close()
    journal.db.close()
    expect(replay("--places", "2").success).toBe(false)
    expect(replay().success).toBe(true)
    const db = new Database(output)
    try {
      const reader = new Reader(db)
      expect(reader.read()).toMatchObject({ finished: true, now: 40 })
      db.run("UPDATE replay SET clock=10, finished=0, generation=generation+1")
      const start = reader.read()
      expect(start).toMatchObject({ replay: true, afterRun: true, gate: true, now: 10 })
      expect(readBuilds(db, 0, start.now).builds.map(b => b.seq)).toEqual([1])
      db.run("UPDATE replay SET clock=35")
      expect(readBuilds(db, 1, reader.read().now).builds).toEqual([])
      expect(readBuilds(db, 2, reader.read().now).builds).toEqual([])
      db.run("UPDATE replay SET clock=40")
      expect(readBuilds(db, 1, reader.read().now).builds.map(b => b.seq)).toEqual([2, 3])
      db.run("UPDATE replay SET generation=generation+1, clock=5")
      const rewind = reader.read()
      expect(rewind.instance).not.toBe(start.instance)
      expect(readBuilds(db, 0, rewind.now).builds).toEqual([])
    } finally { db.close() }
  } finally { rmSync(dir, { recursive: true }) }
})

test("time spacing, range baseline, loss of an exact function and refusals are visible", () => {
  const entry = (at: number, result: Entry["result"]) => ({ seq: at, job: String(at), at, hash: "", result })
  const builds = [entry(10,base),entry(20,{ ...base, exact: 12 }),entry(30,{ reason:"conflict" }),
    entry(50,{ ...base, exact: 11, matchedBytes: 199, changes: [{ ...target, before: 100, after: 94 }] }),
    entry(60,{ reason:"build failed" }),entry(70,{ reason:"duplicate" })]
  expect(progress([], 0)).toBeNull()
  const all = progress(builds, 0)!
  expect(all.points.map(p => p.at)).toEqual([10, 20, 50])
  expect(all.latest.at).toBe(50)
  expect(all.drops).toHaveLength(1)
  expect(all.duplicates).toHaveLength(1)
  expect(all.refused).toHaveLength(2)
  expect(progress(builds, 21)).toMatchObject({ exact:-1, code:-0.25 })
  expect(progress(builds, 51)?.points).toHaveLength(0)
  expect(progress(builds, 51)?.latest.at).toBe(50)
})

test("a correction between reading generation and builds cannot mix two snapshots", () => {
  const dir = mkdtempSync(join(tmpdir(), "engine-snapshot-"))
  const j = new Journal(join(dir, "run.db"))
  const first = j.start(target)
  const writer = new Database(historyPath(j.db), { create: true })
  const query = Database.prototype.query
  try {
    recorder(writer, first).record(null, { ...base, revision: "old" })
    writer.run(`PRAGMA journal_mode=WAL;
      CREATE TABLE build_switch(event INTEGER); INSERT INTO build_switch VALUES(10);
      CREATE TABLE before_switch AS SELECT * FROM build;
      CREATE TABLE verification(id INTEGER PRIMARY KEY,build INTEGER,revision TEXT,at INTEGER,ms INTEGER,manual INTEGER,result TEXT);
      INSERT INTO verification VALUES(1,1,'old',0,0,1,'{"equal":true}')`)
    let changed = false
    Database.prototype.query = function (this: Database, sql: string) {
      const statement = query.call(this, sql)
      if (sql === "SELECT event FROM build_switch") {
        const get = statement.get.bind(statement)
        statement.get = () => {
          const value = get()
          if (!changed) {
            changed = true
            writer.transaction(() => {
              writer.run("UPDATE build_switch SET event=20; DELETE FROM verification")
              writer.run("UPDATE before_switch SET result=?", [JSON.stringify({ ...base, exact: 12 })])
              writer.run("UPDATE build SET result=?", [JSON.stringify({ ...base, revision: "new" })])
            })()
          }
          return value
        }
      }
      return statement
    } as typeof query
    const snapshot = readBuilds(j.db, 0, undefined, 1, 10)
    expect(changed).toBe(true)
    expect(snapshot).toMatchObject({ state: "ok", generation: 10, beforeCorrection: 10,
      builds: [{ result: { revision: "old" } }], verification: { covered: 1 } })
    expect(readBuilds(j.db, 0, undefined, 1, 20)).toMatchObject({ generation: 20, beforeCorrection: 12,
      builds: [{ result: { revision: "new" } }], verification: { covered: 0 } })
  } finally {
    Database.prototype.query = query
    writer.close()
    j.db.close()
    rmSync(dir, { recursive: true })
  }
})
