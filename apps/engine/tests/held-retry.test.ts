import { afterEach, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { scriptedFacts } from "../fake"
import { held, isHeld, settle } from "../held"
import { prepare } from "../lead/schema"
import { leadTools } from "../lead/server"
import { runContinuously, type Pending } from "../lead/run"
import { Journal } from "../store"
import { tools, type Progress } from "../tools"

const job = { unit: "test", source: "test.cpp", symbol: "tick" }
const patch = "diff --git a/test.cpp b/test.cpp\nindex 123..456\n--- a/test.cpp\n+++ b/test.cpp\n@@ -1 +1 @@\n-a\n+b"
const first = { verdict: "natural", class: "plausible", why: "Original evidence.", lines: [], ms: 3 }
const check = { status: "passed", parts_measured: true, frame_parts: [], reasons: [], score_before: 91, score_after: 100, patch }
const prior = { function: job.symbol, patch, commit: "base", first }
const reason = "Second reader unavailable."
const clean: (() => void)[] = []
afterEach(() => { while (clean.length) clean.pop()!() })

function setup(extra = {}, pending = true) {
  const dir = mkdtempSync(join(tmpdir(), "held-retry-"))
  const j = new Journal(join(dir, "private.sqlite"))
  const { db } = j
  clean.push(() => { db.close(); rmSync(dir, { recursive: true }) })
  mkdirSync(join(dir, "build/gc-base"), { recursive: true })
  writeFileSync(join(dir, "build/gc-base/report.json"), JSON.stringify({
    units: [{ name: job.unit, functions: [{ name: job.symbol, size: 4, fuzzy_match_percent: 91 }] }],
    measures: { total_code: 4, matched_code: 0, total_functions: 1 }
  }))
  writeFileSync(join(dir, "objdiff.json"), JSON.stringify({ units: [{ name: job.unit, metadata: { source_path: job.source } }] }))
  prepare(db, dir)
  const id = j.start({ ...job, commit: "base" })
  j.event(id, "check", { ...check, reason: "Original claim.", commit: "base" })
  if (pending) j.event(id, "review-pending", { ...prior, ...extra })
  j.event(id, "review", { ...prior, verdict: "held", why: "no second reading", lines: [], ...extra })
  j.end(id, "held", {})
  const lead = leadTools(db)
  const retry = async (args = {}) => JSON.parse(await lead.find(t => t.name === "retry_held_review")!
    .execute({ id, reason, ...args }, new AbortController().signal))
  // The real queue dispatches only an in-process test callback. No worker or sandbox.
  async function dispatch(run: (item: Pending) => Effect.Effect<void, never> = () => Effect.die("unexpected dispatch")) {
    const fiber = Effect.runFork(runContinuously(db, dir, 1, run))
    try {
      for (let i = 0; i < 100 && db.query("SELECT 1 FROM lead_target WHERE state IN ('waiting','active')").get(); i++)
        await Bun.sleep(10)
      expect(db.query("SELECT 1 FROM lead_target WHERE state IN ('waiting','active')").get()).toBeNull()
      expect(fiber.pollUnsafe()).toBeUndefined()
    } finally { await Effect.runPromise(Fiber.interrupt(fiber)) }
  }
  return { j, db, id, retry, dispatch }
}

test("only an affirmative first answer with matching engine evidence and no second reading qualifies", async () => {
  for (const extra of [
    { second: { verdict: "nudge", why: "no second reading" } }, { second: null }, { why: "different hold" }, { by: "audit" },
    { first: { ...first, verdict: "unsure" } }, { first: { ...first, class: "uncertain" } },
    { first: { ...first, verdict: "nudge", class: "trick" } }, { first: undefined }, { disputedParts: [] },
    { unsupportedParts: [] }, { patch: patch + "+changed" }, { verdict: "nudge" },
    { frameParts: [{ id: "x", file: job.source, line: 1, moves: 1, exact: [], hunk: patch }] }
  ]) {
    const { db, retry } = setup(extra)
    await expect(retry()).rejects.toThrow("positive")
    expect(db.query("SELECT * FROM lead_target").get()).toBeNull()
    expect(held(db).total).toBe(1)
  }
  await expect(setup({}, false).retry()).rejects.toThrow("positive")
  const { retry, db, id } = setup()
  await expect(retry({ reason: " " })).rejects.toThrow("arguments")
  await expect(retry({ allow: {}, settledJob: id })).rejects.toThrow("arguments")
  settle(db, id, "refuse", "Real refusal.")
  await expect(retry()).rejects.toThrow("positive")
})

test("retry is opt-in, cannot settle concurrently or smuggle approvals, and revalidates at claim", async () => {
  for (const change of ["review", "payload", "source"]) {
    const { j, id, db, retry, dispatch } = setup()
    j.event(id, "import", { allow: { by: "owner" }, takeout: { by: "audit" } })
    expect(await retry()).toEqual({ job: id, target: 1, queued: true })
    expect(isHeld(db, job)).toBe(true)
    const row = db.query<{ imported: string }, []>("SELECT imported FROM lead_target").get()!
    expect(JSON.parse(row.imported)).toEqual({ from: id, patch, note: "Original claim.", reviewRetry: true })
    await expect(retry()).rejects.toThrow("pending")
    for (const d of ["accept", "refuse"]) expect(() => settle(db, id, d, reason)).toThrow("pending")
    if (change === "review") j.event(id, "review", { ...prior, verdict: "held", why: "read both", second: first })
    if (change === "payload") db.run("UPDATE lead_target SET imported=json_set(imported,'$.settledJob',?)", [id])
    if (change === "source") db.run("UPDATE lead_target SET source='stale.cpp'")
    await dispatch()
    expect(held(db).items[0]).toMatchObject({ job: id, retry: { state: "obsolete" } })
    expect(j.export(id)?.settlements).toBeEmpty()
  }
})

for (const outcome of ["publish", "changed", "duplicate", "refusal", "disagreement"]) test("fresh review on current base: " + outcome, async () => {
  const { j, db, id, retry, dispatch } = setup()
  await retry()
  let child = "", checked = 0, built = 0
  const readings: string[] = []
  const current = outcome === "changed" ? patch.replace("+b", "+c") : patch.replace("123", "abc").replace("-1 +1", "-4 +4")
  const raw = JSON.stringify({ ...check, patch: current })
  const answer = (reader: string, refuse: boolean) => ({ classified: true, usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    text: JSON.stringify({ class: refuse ? "trick" : "supported", why: reader, lines: refuse ? ["+b"] : [], hint: refuse ? "check" : "" }) })
  await dispatch(({ imported, ...target }) => Effect.gen(function* () {
    child = j.start({ ...target, origin: "import", from: id, commit: "current" })
    expect(() => settle(db, id, "accept", reason)).toThrow("pending")
    expect(imported).toEqual({ from: id, reviewRetry: true, note: "Original claim.", patch, extracted: true })
    const state: Progress = { firstDiff: [], commit: "current", writing: false, budgetMs: 1, deadline: 0, repeats: 0 }
    const box = { name: "fake", exec: () => Effect.succeed("source"), gc: () => Effect.succeed(raw) }
    const { checkFinish } = tools(target, child, j, box, state, async input => {
      readings.push(JSON.stringify(input))
      return answer("fresh first", outcome === "refusal")
    }, () => {}, { retryPatch: imported!.patch, facts: scriptedFacts,
      recheckPatch: () => { checked++; return Effect.succeed(raw) },
      second: async input => { readings.push(JSON.stringify(input)); return answer("fresh second", outcome === "disagreement") },
      shared: { latest: () => "current", origin: () => undefined, integrate: () => {
        built++
        const result = outcome === "duplicate" ? { reason: "duplicate" as const } :
          { revision: "published", changes: [], report: "fixture", exact: 1, total: 1, codeBytes: 4, matchedBytes: 4 }
        j.event(child, "integration", { result })
        return Effect.succeed(result)
      } }
    })
    yield* checkFinish(imported!.note, true, true).pipe(Effect.orDie)
    j.end(child, state.stop === "held" ? "held" : state.clue ? "clue" : state.best ? "passed" : "rejected", {})
  }))
  expect(checked).toBe(1)
  expect(readings).toHaveLength(outcome === "changed" ? 0 : outcome === "refusal" ? 1 : 2)
  if (readings.length === 2) expect(readings[1]).toEqual(readings[0])
  expect(readings.join()).not.toContain("Original evidence.")
  expect(readings.join()).not.toContain(reason)
  expect(built).toBe(["publish", "duplicate"].includes(outcome) ? 1 : 0)
  expect(held(db).total).toBe(outcome === "publish" ? 0 : 1)
  expect(j.export(id)?.job.status).toBe(outcome === "publish" ? "retried" : "held")
  expect(j.export(id)?.result.check).toBeUndefined()
  expect(j.export(id)?.reviewRetryRequests).toMatchObject([{ target: 1, reason }])
  expect(j.export(id)?.reviewRetryResults).toMatchObject([{ target: 1, job: child, resolved: outcome === "publish", retryable: false }])
  expect(j.export(child)?.settlements).toBeEmpty()
  if (outcome === "publish") expect(j.export(child)?.result.check.integrated).toBe("published")
  else expect(held(db).items[0]).toMatchObject({ job: id, retry: { job: child, state: "done" } })
  await expect(retry()).rejects.toThrow("positive")
})

test("crash during a second reading keeps one original hold, links the child and never requeues on restart", async () => {
  const { j, id, db, retry, dispatch } = setup()
  await retry()
  db.run("UPDATE lead_target SET state='active'")
  const child = j.start({ ...job, retryOf: id, targetId: 1, origin: "import", from: id })
  j.event(child, "review-pending", { ...prior, first: { ...first, why: "New first answer." } })
  await dispatch()
  j.recover(() => false)
  expect(held(db).total).toBe(1)
  expect(held(db).items[0]).toMatchObject({ job: id, first, retry: { job: child, status: "retry-held",
    reading: { first: { why: "New first answer." }, why: "no second reading" } } })
  expect(db.query("SELECT count(*) n FROM event WHERE job=? AND kind='held-review-ended'").get(id)).toEqual({ n: 1 })
  expect(j.export(child)?.result.check).toBeUndefined()
  expect(await retry()).toMatchObject({ target: 2, queued: true })
  db.run("UPDATE lead_target SET state='active' WHERE id=2")
  const again = j.start({ ...job, retryOf: id, targetId: 2, origin: "import", from: id })
  j.event(again, "review", { ...prior, verdict: "held", why: "no second reading", lines: [] })
  j.end(again, "held", {})
  await dispatch()
  expect(held(db).items).toMatchObject([{ job: id, retry: { job: again, status: "retry-held" } }])
  expect(j.export(id)?.reviewRetryResults.map(r => r.job)).toEqual([child, again])
})

test("a failed or interrupted attempt cannot publish, duplicate or automatically requeue a hold", async () => {
  for (const status of ["failed", "interrupted", "passed", "held"]) {
    const { j, id, db, retry, dispatch } = setup()
    await retry()
    db.run("UPDATE lead_target SET state='active'")
    const child = j.start({ ...job, retryOf: id, targetId: 1, origin: "import", from: id })
    if (status === "held") j.event(child, "review-pending", { ...prior, first: { ...first, verdict: "unsure", class: "uncertain" } })
    if (status === "passed") j.event(child, "review", { ...prior, second: first, verdict: "natural" })
    if (status !== "interrupted") j.end(child, status, {})
    await dispatch()
    expect(held(db).items).toMatchObject([{ job: id, retry: { job: child, state: "done" } }])
    expect(j.export(id)?.reviewRetryResults).toMatchObject([{ job: child, resolved: false, retryable: false }])
    await expect(retry()).rejects.toThrow("positive")
  }
})

test("a scripted engine, stale target and a duplicate hold cannot start a retry", async () => {
  const { j, db, id, retry } = setup({ first: { ...first, class: "supported" } })
  db.run("UPDATE lead_settings SET scripted=1")
  await expect(retry()).rejects.toThrow("real readers")
  db.run("UPDATE lead_settings SET scripted=0")
  db.run("UPDATE job SET source='old.cpp' WHERE id=?", [id])
  await expect(retry()).rejects.toThrow("no longer open")
  db.run("UPDATE job SET source=? WHERE id=?", [job.source, id])
  const another = j.start(job)
  j.event(another, "review", { ...prior, verdict: "held", why: "disagreement", second: { verdict: "nudge" } })
  j.end(another, "held", {})
  await expect(retry()).rejects.toThrow("positive")
  expect(db.query("SELECT * FROM lead_target").get()).toBeNull()
})
