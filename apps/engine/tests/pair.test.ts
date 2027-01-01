import { expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { held, settle } from "../held"
import { sameEdits } from "../pair"
import { inspectionBudget, verdictSchema } from "../review-cli"
import type { Input, Reviewer } from "../review"
import { scriptedFacts } from "../fake"
import { Journal } from "../store"
import { tools, type Progress } from "../tools"
import { Reader } from "../view/reader"

test("each judge gets a reminder at 30 inspections and can give a verdict after 40", async () => {
  const budget = inspectionBudget()
  const signal = new AbortController().signal
  let reads = 0
  const tool = { name: "read", description: "Read", inputSchema: {}, execute: async () => "line " + ++reads }
  for (let n = 1; n <= 40; n++) {
    const result = await budget.execute(tool, {}, signal)
    if (n === 30) expect(result).toContain("line 30\nYou have made 30 inspections. Return your decision now.")
    else expect(result).toBe("line " + n)
  }
  expect(budget.maxCalls).toBeGreaterThan(40)
  expect(await budget.execute(tool, {}, signal)).toContain("limit reached")
  expect(reads).toBe(40)
  expect(budget.inspections).toHaveLength(40)
  const other = inspectionBudget()
  await other.execute({ ...tool, name: "grep" }, { path: "caller.cpp", pattern: "private" }, signal)
  expect(other.inspections).toEqual([{ tool: "grep", target: "caller.cpp" }])
  expect(await inspectionBudget().execute(tool, {}, signal)).toBe("line 42")
})

const job = { unit: "timer", symbol: "tick", source: "timer.cpp" }
const patch = "diff --git a/a b/a\nindex 123..456\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-a\n+b"
function answer(why: string, trick = false, frame_parts?: unknown) {
  return { classified: true, usage: { input: 3, cacheRead: 1, cacheWrite: 2, output: 4 },
    text: JSON.stringify({ class: trick ? "trick" : frame_parts ? "supported" : "plausible", why, frame_parts,
      lines: trick ? ["+b"] : [], hint: trick ? "Check b" : "" }) }
}

const part = { id: "3f9a1c02", file: "timer.cpp", line: 3, hunk: patch, moves: 1, exact: ["tick"] }
const another = { ...part, id: "abc12345", line: 6, hunk: "+++ b/timer.cpp\n@@ -6 +6 @@\n+" + "x".repeat(1900), exact: [] }
const proof = { id: part.id, fact: "The map names the member.", where: "tick__5TimerFv" }
const otherProof = { ...proof, id: another.id, fact: "The finished caller uses this field.", where: "clock.cpp:50" }
const none = { id: another.id, fact: "none" }

function setup(j: Journal, second: Reviewer, refuse = false,
  frames?: { answers?: unknown; settled?: string; parts?: Input["frame_parts"] },
  source?: { verified?: object; first?: Reviewer; disabled?: boolean }) {
  const id = j.start(job)
  const state: Progress = { firstDiff: [], writing: false, deadline: 0, budgetMs: 10, repeats: 0 }
  let published = 0, first: Input | undefined
  const check = { patch, status: "passed", parts_measured: true, frame_parts: [], score_before: 85, score_after: 100, reasons: [] }
  const vote = { ...check, status: "rejected", reasons: ["only the stack frame supports this edit: loop"],
    frame_parts: [part], falls: [], worse: [] }
  const box = { name: "fake", exec: () => Effect.succeed("text"), gc: () => Effect.succeed(JSON.stringify(
    source ? { ...vote, source_review: true, fresh: true, warnings: ["worker claim"] } : check)) }
  const { checkFinish } = tools(job, id, j, box, state, async (input, signal) => {
    first = structuredClone(input)
    return source?.first ? source.first(input, signal) : answer("Opus reason", refuse, frames?.answers)
  }, () => {}, {
    facts: scriptedFacts,
    // The worker's own check omits all parts. Only the private checker sees them.
    ...(frames && { verifyMatch: true, recheckPatch: () => Effect.succeed(JSON.stringify({
      ...check, frame_parts: frames.parts ?? [part, another], evidence: ["a".repeat(3000)]
    })) }),
    ...(source && { sourceReview: !source.disabled, recheckPatch: (_: string, args: string[]) => {
      expect(args).toContain("--source-review")
      return Effect.succeed(JSON.stringify({ ...vote, warnings: ["compare loop"], ...source.verified }))
    } }),
    ...(frames?.settled && { settlement: { patch, job: frames.settled, reason: "Audit found a source." } }),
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
  return { id, state, published: () => published, effect: checkFinish("Try this", !frames) }
}

test("both readers get the private frame hunks first and can cite different outside sources", async () => {
  const j = new Journal(":memory:")
  try {
    const run = setup(j, async input => {
      expect(Object.keys(input)[0]).toBe("frame_parts")
      expect(input.frame_parts).toEqual([part, another])
      expect(input.facts?.evidenceOmitted).toBe(1)
      expect(JSON.stringify(input)).not.toContain(proof.fact)
      return answer("Astra", false, [otherProof, { ...proof, where: "clock.cpp:13" }])
    }, false, { answers: [proof, otherProof] })
    await Effect.runPromise(run.effect)
    expect(run.published()).toBe(1)
    expect(j.export(run.id)!.reviews[0]).toMatchObject({ verdict: "natural",
      first: { frame_parts: [proof, otherProof] }, second: { frame_parts: [otherProof, { where: "clock.cpp:13" }] } })
    expect(JSON.parse(verdictSchema()).required).not.toContain("frame_parts")
    const schema = JSON.parse(verdictSchema([part.id, another.id]))
    expect(schema.required).toContain("frame_parts")
    expect(schema.properties.frame_parts.items.properties.id.enum).toEqual([part.id, another.id])
  } finally { j.db.close() }
})

test("an unsupported, missing, duplicate or incomplete answer holds without inventing a trick", async () => {
  const j = new Journal(":memory:")
  try {
    for (const answers of [[proof, none], [proof], [proof, otherProof, otherProof],
      [proof, { ...otherProof, id: "bad" }], [proof, { ...otherProof, where: " " }], [proof, { id: another.id }],
      [proof, { ...otherProof, where: "support.claim" }]]) {
      const run = setup(j, async () => answer("Astra", false, answers), false, { answers: [proof, none] })
      await Effect.runPromise(run.effect)
      expect(run.state.stop).toBe("held")
      expect(run.state.clue).toBeUndefined()
      expect(j.export(run.id)!.reviews[0]).toMatchObject({ verdict: "held", unsupportedParts: [another] })
      expect(run.published()).toBe(0)
      expect(j.usage(run.id)).toEqual({ new_input: 10, cached_input: 2, output: 8 })
    }
    const stale = setup(j, async () => answer("Astra", false, [proof, otherProof, { ...proof, id: "stale" }]),
      false, { answers: [proof, otherProof] })
    await Effect.runPromise(stale.effect)
    expect(stale.state.stop).toBe("held")
    expect(stale.published()).toBe(0)
    const omitted = setup(j, async () => answer("Astra", false, [proof, otherProof]), false, {})
    await Effect.runPromise(omitted.effect)
    expect(omitted.state.stop).toBe("held")
    expect(omitted.published()).toBe(0)
    const bare = setup(j, async () => ({ ...answer("Astra"),
      text: JSON.stringify({ class: "trick", lines: [], hint: "", why: "No source.", frame_parts: [proof, none] })
    }), false, { answers: [proof, none] })
    await Effect.runPromise(bare.effect)
    expect(bare.state.stop).toBe("held")
    expect(j.export(bare.id)!.reviews[0].second.attempt).toBe(1)
  } finally { j.db.close() }
})

for (const firstRefuses of [true, false]) test("a frame dispute names both answers even if the first reader refuses: " + firstRefuses, async () => {
  const j = new Journal(":memory:")
  try {
    const first = firstRefuses ? none : otherProof, second = firstRefuses ? otherProof : none
    const run = setup(j, async () => answer("Astra", !firstRefuses, [proof, second]), firstRefuses,
      { answers: [proof, first] })
    await Effect.runPromise(run.effect)
    expect(run.state.stop).toBe("held")
    expect(run.published()).toBe(0)
    j.end(run.id, "held", {})
    expect(held(j.db).items[0].disputedParts).toEqual([{ ...another, first, second }])
    const settled = setup(j, async () => answer("Astra"), false, { settled: run.id })
    await Effect.runPromise(settled.effect)
    expect(settled.published()).toBe(1)
    expect(j.export(settled.id)!.reviews[0].by).toBe("audit")
    const fresh = setup(j, async () => answer("Astra"), false, { settled: run.id, parts: [{ ...part, id: "11111111" }] })
    await Effect.runPromise(fresh.effect)
    expect(fresh.state.stop).toBe("held")
    expect(fresh.published()).toBe(0)
  } finally { j.db.close() }
})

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

test("a clean exact frame-only loop reaches both readers, never on the worker's word", async () => {
  const j = new Journal(":memory:")
  const rationale = [{ id: part.id, fact: "Both panes are shown in the original order.", where: "timer.cpp:3" }]
  const frames = { answers: rationale }
  try {
    const run = setup(j, async input => {
      expect(input.facts?.warnings).toContain("compare loop")
      expect(input.facts?.warnings).not.toContain("worker claim")
      expect(input.coverage?.counts?.frame_parts).toBe(1)
      return answer("The bounds cover both panes.", false, rationale)
    }, false, frames, {})
    await Effect.runPromise(run.effect)
    expect(run.published()).toBe(1)
    expect(run.state.best).toMatchObject({ fresh: true, source_review: true, integrated: "built" })
    const fall = { unit: "clock", function: "read", from: 100, to: 99, bytes: 4, change: "frame" }
    for (const verified of [{ reasons: ["only the stack frame supports this edit", "wrong value"] },
      { parts_measured: false }, { frame_parts: [] }, { score_after: 99 }, { patch: "different" }, { worse: [fall] },
      { falls: [fall] }, { map_errors: ["mismatch"] }, { worse: null }]) {
      const bad = setup(j, async () => answer("Second", false, rationale), false, frames, { verified })
      await Effect.runPromise(bad.effect)
      expect(bad.published()).toBe(0)
      expect(j.export(bad.id)!.reviews).toBeEmpty()
    }
    const old = setup(j, async () => answer("Second", false, rationale), false, frames, { disabled: true })
    await Effect.runPromise(old.effect)
    expect(old.published()).toBe(0)
    expect(j.export(old.id)!.reviews).toBeEmpty()
  } finally { j.db.close() }
})

test("either reader can hold an exact match with a specific missing check", async () => {
  const j = new Journal(":memory:")
  const why = "Check the caller in clock.cpp."
  const unsure: Reviewer = async () => ({ ...answer(why), text: JSON.stringify({
    class: "uncertain", lines: [], why, hint: "", frame_parts: [proof]
  }) })
  try {
    for (const first of [true, false]) {
      const run = setup(j, first ? async () => answer("Read", false, [proof]) : unsure,
        false, { answers: [proof] }, first ? { first: unsure } : {})
      await Effect.runPromise(run.effect)
      expect(run.state.stop).toBe("held")
      expect(run.state.clue).toBeUndefined()
      expect(run.published()).toBe(0)
      expect(j.export(run.id)!.reviews[0]).toMatchObject({ verdict: "held", why, lines: [] })
    }
  } finally { j.db.close() }
})
