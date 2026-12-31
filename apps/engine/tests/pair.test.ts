import { expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { held, settle } from "../held"
import { sameEdits } from "../pair"
import type { Input, Reviewer } from "../review"
import { Journal } from "../store"
import { tools, type Progress } from "../tools"
import { Reader } from "../view/reader"

const job = { unit: "timer", symbol: "tick", source: "timer.cpp" }
const patch = "diff --git a/a b/a\nindex 123..456\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-a\n+b"
function answer(why: string, trick = false) {
  return { classified: true, usage: { input: 3, cacheRead: 1, cacheWrite: 2, output: 4 },
    text: JSON.stringify({ class: trick ? "trick" : "plausible", why,
      lines: trick ? ["+b"] : [], hint: trick ? "Check b" : "" }) }
}

function setup(j: Journal, second: Reviewer, refuse = false) {
  const id = j.start(job)
  const state: Progress = { firstDiff: [], writing: false, deadline: 0, budgetMs: 10, repeats: 0 }
  let published = 0, first: Input | undefined
  const box = { name: "fake", exec: () => Effect.succeed("text"), gc: () => Effect.succeed(JSON.stringify({
    patch, status: "passed", score_before: 85, score_after: 100, reasons: [] })) }
  const { checkFinish } = tools(job, id, j, box, state, async input => {
    first = structuredClone(input)
    return answer("Opus reason", refuse)
  }, () => {}, {
    second: async (input, signal) => {
      expect(input).toEqual(first!)
      expect(JSON.stringify(input)).not.toContain("Opus reason")
      return second(input, signal)
    },
    shared: { latest: () => "current", origin: () => undefined, integrate: () => {
      published++
      return Effect.succeed({ revision: "built", exact: 1, total: 1, matchedBytes: 4, codeBytes: 4, changes: [], report: "ok" })
    } }
  })
  return { id, state, published: () => published, effect: checkFinish("Try this", true) }
}

test("two independent approvals publish once and both readings own their tokens", async () => {
  const j = new Journal(":memory:")
  try {
    const run = setup(j, async () => answer("Astra reason"))
    await Effect.runPromise(run.effect)
    expect(run.published()).toBe(1)
    expect(j.export(run.id)!.reviews).toMatchObject([{ verdict: "natural",
      first: { why: "Opus reason" }, second: { why: "Astra reason" } }])
    expect(j.usage(run.id)).toEqual({ new_input: 10, cached_input: 2, output: 8 })
  } finally { j.db.close() }
})

test("the first refusal gives the worker its reason and never starts Astra", async () => {
  const j = new Journal(":memory:")
  try {
    let calls = 0
    const run = setup(j, async () => { calls++; return answer("Astra") }, true)
    expect(await Effect.runPromise(run.effect)).toMatchObject({ status: "clue", why: "Opus reason" })
    expect(calls).toBe(0)
    expect(run.published()).toBe(0)
  } finally { j.db.close() }
})

for (const failure of [false, true]) test(failure ? "two failed second readings hold the patch" : "disagreement holds without feedback", async () => {
  const j = new Journal(":memory:")
  try {
    let calls = 0
    const run = setup(j, async () => {
      calls++
      if (failure) throw new Error("Invalid request: limit")
      return answer("Astra reason", true)
    })
    expect(await Effect.runPromise(run.effect)).toBe("Coding is over.")
    expect(calls).toBe(failure ? 2 : 1)
    expect(run.published()).toBe(0)
    expect(run.state.stop).toBe("held")
    expect(run.state.clue).toBeUndefined()
    j.end(run.id, "held", {})
    expect(held(j.db).items).toMatchObject([{ patch, job: run.id, first: { why: "Opus reason" },
      why: failure ? "no second reading" : "Astra reason", ...(!failure && { second: { why: "Astra reason" } }) }])
    expect(new Reader(j.db).read().rows[0]).toMatchObject({ status: "held", savedNatural: false, final: null })
    expect(j.history(job)).toEqual([])
    settle(j.db, run.id, "refuse", "Audit reason")
    expect(j.history(job)).toMatchObject([{ clue: { why: "Audit reason", patch } }])
    expect(held(j.db).total).toBe(0)
    expect(() => settle(j.db, run.id, "accept", "too late")).toThrow("not held")
  } finally { j.db.close() }
})

test("restart during the second reading keeps the patch and first answer without accepting it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pair-"))
  const file = join(dir, "journal.db")
  const j = new Journal(file)
  const started = Promise.withResolvers<void>()
  const run = setup(j, async () => { started.resolve(); return new Promise(() => {}) })
  const fiber = Effect.runFork(run.effect)
  try {
    await started.promise
    await Effect.runPromise(Fiber.interrupt(fiber))
    const next = new Journal(file)
    try {
      next.recover(() => false)
      next.recover(() => false)
      expect(held(next.db).items).toMatchObject([{ job: run.id, patch, first: { why: "Opus reason" }, why: "no second reading" }])
      expect(next.export(run.id)!.reviews).toHaveLength(1)
      expect(next.export(run.id)!.result.check).toBeUndefined()
      expect(run.published()).toBe(0)
    } finally { next.db.close() }
  } finally { j.db.close(); rmSync(dir, { recursive: true }) }
})

test("an audit approval follows the same edit to a new base but not a changed patch", () => {
  expect(sameEdits(patch, patch.replace("123", "abc").replace("-1 +1", "-3 +3"))).toBe(true)
  expect(sameEdits(patch, patch.replace("+b", "+c"))).toBe(false)
})

test("a fresh second session can recover one failed attempt", async () => {
  const j = new Journal(":memory:")
  try {
    let calls = 0
    const run = setup(j, async () => {
      if (++calls === 1) throw new Error("Invalid request: limit")
      return answer("Verified")
    })
    await Effect.runPromise(run.effect)
    expect(calls).toBe(2)
    expect(run.published()).toBe(1)
    expect(j.export(run.id)!.reviews[0].second.attempt).toBe(2)
  } finally { j.db.close() }
})
