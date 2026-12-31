import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { imports } from "../jobs"
import { scriptedFacts } from "../fake"
import { auditHistory, Journal } from "../store"
import { tools } from "../tools"
import type { Input } from "../review"
import { emptyUsage } from "../gateway"
import { assessRepair, codeGains, countGains, differentFalls, allRepaired, repairSearch, repairProof } from "../repair"
import type { Check } from "../tools"

const part = (path: string) => `diff --git a/${path} b/${path}
index 12345678..abcdef01 100644
--- a/${path}
+++ b/${path}
@@ -1 +1 @@
-before
+after
`
const header = part("libs/include/common.hpp"), body = part("src/target.cpp")
const caller = part("src/first.cpp"), next = part("src/second.cpp")

test("facts and fresh checks agree on both endpoints of every code fall within 0.05", () => {
  const a = { unit: "u", function: "a", from: 90, to: 89.9, bytes: 0, change: "code" as const }
  const frame = { ...a, function: "b", change: "frame" as const, to: 89.99 }
  const fact = { unit: "u", function: "a", from: 90.05, to: 89.85 }
  expect(differentFalls([a, frame], [fact], true)).toEqual([])
  expect(differentFalls([a], [frame, a])).toEqual([])
  expect(differentFalls([a], [], true)).toEqual(["u / a"])
  expect(differentFalls([a], [{ ...fact, unit: "v" }], true)).toEqual(["u / a", "v / a"])
  expect(differentFalls([a], [{ ...fact, to: 89.8499 }], true)).toEqual(["u / a"])
})

function trial(score: (patch: string) => Partial<Check>, whole = false) {
  const extract = repairSearch("src/target.cpp")
  const tried: string[] = []
  const run = (changes: string, base = "base") => Effect.runPromise(extract(changes, () => base, patch => {
    tried.push(patch)
    return Effect.succeed({ job: "child", check: { patch, status: "rejected" as const, score_before: 90,
      score_after: null, reasons: [], ...score(patch) } })
  }, whole))
  return { tried, run }
}

test("a failed header build adds the named callers or tries all callers once if none are named", async () => {
  for (const error of ["FAILED: build/src/second.o", "src/second.cpp:42", "compile error"]) {
    const { tried, run } = trial(p => p.includes(next) ? { integrated: "rev" } : { reasons: [error] })
    const all = error === "compile error"
    expect(await run(header + caller + body + next)).toEqual({ job: "child", rest: all ? body : caller + body })
    expect(tried).toEqual([header, header + (all ? caller : "") + next])
  }
})

test("cached losses let a later finish add another caller on the same revision", async () => {
  const { tried, run } = trial(p => p.includes(next) ? { integrated: "rev" } : { score_after: 95, worse: ["loss"] })
  expect(await run(body)).toBeUndefined()
  expect(await run(header + caller + body)).toBeUndefined()
  expect(await run(header + caller + body + next)).toEqual({ job: "child", rest: body })
  expect(tried).toEqual([header, header + caller, header + caller + next])
  await run(header, "new")
  expect(tried.at(-1)).toBe(header)
})

test("one finish runs at most four new extraction checks", async () => {
  const { tried, run } = trial(() => ({ score_after: 95, worse: ["loss"] }))
  await run(header + Array.from({ length: 10 }, (_, n) => part("src/" + n + ".cpp")).join(""))
  expect(tried).toHaveLength(4)
})

test("worker history finds audit removals without scanning unrelated events", () => {
  const j = new Journal(":memory:")
  try {
    const target = { unit: "demo", symbol: "demo", source: "value.cpp" }
    const id = j.start(target)
    for (let i = 0; i < 1000; i++) j.event(id, "message", { role: "assistant" })
    expect(j.history(target)).toEqual([])
    const plan = j.db.query("EXPLAIN QUERY PLAN " + auditHistory).all(target.unit, target.symbol)
    expect(plan).toContainEqual(expect.objectContaining({ detail: expect.stringMatching(/SEARCH e .*audit_removals/) }))
  } finally { j.db.close() }
})

test("the audit import requires a reason, distinct losses and no other exception", () => {
  const item = { source: "a.cpp", unit: "a", symbol: "f", patch: header, note: "audit" }
  const loss = { unit: "a", function: "f", from: 100, to: 99 }
  const audit = { by: "audit", reason: "Remove a forced temporary", rows: [loss] }
  const accepts = (change: object, other = {}) =>
    Schema.decodeUnknownOption(imports)([{ ...item, takeout: { ...audit, ...change }, ...other }])._tag === "Some"
  expect(accepts({})).toBe(true)
  expect(accepts({ rows: [] })).toBe(true)
  for (const change of [{ reason: " " }, { by: "worker" }, { rows: [loss, loss] }, { rows: [{ ...loss, to: 100 }] },
    { rows: [{ ...loss, from: 101 }] }]) expect(accepts(change)).toBe(false)
  for (const other of [{ support: "claim" }, { repair: true }, { code_right: true }, { code_gain: true }])
    expect(accepts({}, other)).toBe(false)
})

test("only a supported import can use a fresh, passed repair check with falls", () => {
  const row = { source: "src/target.cpp", unit: "demo", symbol: "target", patch: header, note: "repair", repair: true }
  const support = "Independent proof."
  expect(Schema.decodeUnknownOption(imports)([row])._tag).toBe("None")
  expect(Schema.decodeUnknownOption(imports)([{ ...row, support }])._tag).toBe("Some")
  expect(Schema.decodeUnknownOption(imports)([{ ...row, support, code_right: true }])._tag).toBe("None")
  const frame = { unit: "demo", function: "other", to: 99.9, change: "frame" }
  const allow = { by: "Owner", words: "Approved", rows: [frame] }
  expect(Schema.decodeUnknownOption(imports)([{ ...row, support, allow }])._tag).toBe("Some")
  const partial = { ...row, repair: false, code_gain: true }
  expect(Schema.decodeUnknownOption(imports)([partial])._tag).toBe("Some")
  for (const other of [{ allow }, { code_right: true }, { repair: true, support }])
    expect(Schema.decodeUnknownOption(imports)([{ ...partial, ...other }])._tag).toBe("None")
  for (const invalid of [{ words: " " }, { by: "" }, { rows: [] }, { rows: [frame, frame] },
    { rows: [{ ...frame, to: -1 }] }, { rows: [{ ...frame, change: "code" }] }])
    expect(Schema.decodeUnknownOption(imports)([{ ...row, support, allow: { ...allow, ...invalid } }])._tag).toBe("None")
  const movement = { unit: "demo", change: "code" as const, from: 90, code_errors_before: 4, code_errors_after: 0 }
  const better = ["a", "b", "c", "d"].map(name => ({ ...movement, function: name, to: 100 }))
  const falls = ["e", "f", "g"].map(name => ({ ...movement, function: name, to: 89.91, bytes: 0 }))
  const check = { ...row, support, status: "passed" as const, score_before: 90, score_after: 95,
    reasons: [], fresh: true, better, worse: [], falls }
  expect(repairProof(check)).toEqual(better)
  for (const change of [{ support: undefined }, { fresh: false }, { status: "rejected" as const }])
    expect(repairProof({ ...check, ...change })).toBeUndefined()
})

test("only a prepared .cpp repair can skip the header, and every change must improve code", () => {
  const better = ["a", "b", "c", "d", "e"].map(name =>
    ({ unit: "demo", function: name, from: 90, to: 99, change: "code" as const, code_errors_before: 4, code_errors_after: 1 }))
  const check = { status: "passed" as const, patch: body + caller, score_before: 90, score_after: 99,
    reasons: [], fresh: true, support: "Check all callers.", better, worse: [], falls: [] }
  expect(repairProof(check)).toEqual(better)
  expect(assessRepair({ ...check, support: undefined }).reason).toContain("shared header")
  expect(assessRepair({ ...check, better: better.slice(0, 2) }).reason).toContain("three independent")
  for (const change of [{ fresh: false }, { patch: body + part("src/other.c") }, { worse: [better[0]] },
    { falls: [{ ...better[0], function: "other", to: 89.99, bytes: 0 }] },
    ...["frame", undefined].map(change => ({ better: [...better.slice(1), { ...better[0], change }] }))])
    expect(repairProof({ ...check, ...change })).toBeUndefined()
})

test("require three separate code gains without an unapproved decline", () => {
  const gain = { unit: "a", function: "read", from: 90, to: 95, change: "code" as const, family: null, code_errors_before: 4, code_errors_after: 2 }
  const better = [gain, { ...gain, function: "copy", family: "template" }, { ...gain, function: "other" }]
  const check = { status: "passed" as const, score_before: 90, score_after: 95, patch: header, reasons: [], better, worse: [] }
  expect(repairProof(check)).toEqual(better)
  expect(countGains(codeGains([gain, gain, { ...gain, function: "old", change: undefined }]))).toBe(1)
  for (const after of [4, 5, -1, 0.5, null, undefined]) {
    const rows = better.map(r => ({ ...r, code_errors_after: after }))
    expect(repairProof({ ...check, better: rows })).toBeUndefined()
  }
  const old = better.map(({ code_errors_before, code_errors_after, ...r }) => r)
  expect(codeGains(old)).toHaveLength(0)
  expect(codeGains(old, true)).toHaveLength(3)
  for (const last of [{ change: "frame" }, { change: undefined }, { family: "template" }, { function: "read" }, { to: 90 }])
    expect(repairProof({ ...check, better: [...better.slice(0, 2), { ...better[2], ...last }] })).toBeUndefined()
  for (const extra of [{ patch: body }, { status: "rejected" as const }, { score_after: 100 }, { worse: [gain] },
    { falls: [{ ...gain, change: "frame" as const, from: 95, to: 94, bytes: 4 }] }])
    expect(repairProof({ ...check, ...extra })).toBeUndefined()
})

test("a repaired size or value proves a patch that moves no score, and only frame falls may stand beside it", () => {
  const row = { unit: "demo", function: "helper", map: 80, before: 88, now: 80, state: "repaired", callers: ["read"] }
  const value = { unit: "demo", function: "reader", original: "1.0", before: "2.0", now: "1.0", state: "repaired" }
  const check = { status: "passed" as const, patch: body, score_before: 90, score_after: 90,
    reasons: [], better: [], worse: [], falls: [], sizes: [row] }
  expect(repairProof(check)).toEqual([])
  expect(repairProof({ ...check, sizes: [], values: [value] })).toEqual([])
  expect(repairProof({ ...check, sizes: [], values: [{ ...value, state: "wrong" }] })).toBeUndefined()
  expect(allRepaired({ sizes: [row, { ...row, state: "unproved" }, null], values: [value] })).toEqual([
    { unit: "demo", function: "helper", state: "repaired" }, { unit: "demo", function: "reader", original: "1.0", state: "repaired" }])
  const fall = { unit: "demo", function: "other", from: 90, to: 89.99, bytes: 0 }
  for (const change of [{ sizes: [] }, { sizes: undefined }, ...["unproved", "wrong", "lost", "new"].map(state => ({ sizes: [{ ...row, state }] })),
    { falls: [fall] }, { worse: [fall] }, { status: "nothing" as const }, { score_after: 100 }])
    expect(repairProof({ ...check, ...change })).toBeUndefined()
  expect(repairProof({ ...check, falls: [fall], fresh: true, support: "The map." })).toBeUndefined()
  const allowed = { ...fall, function: "finished", from: 100, to: 99.86, change: "frame" as const, approved: true }
  const unlisted = { ...check, fresh: true, support: "The map." }
  const imported = { ...unlisted, allow: { by: "owner", words: "Yes.", rows: [{ unit: "demo", function: "finished", change: "frame", to: 99.86 }] as const } }
  const open = { ...fall, change: "frame" as const }
  for (const given of [{ ...imported, falls: [allowed] }, { ...imported, falls: [allowed, open] }, { ...unlisted, falls: [open] }])
    expect(repairProof(given)).toEqual([])
  for (const given of [{ ...imported, falls: [allowed, fall] }, { ...imported, falls: [{ ...allowed, change: "code" as const }] },
    { ...imported, falls: [{ ...allowed, approved: false }] }, { ...unlisted, falls: [allowed] }, { ...imported, falls: [allowed], sizes: [] }])
    expect(repairProof(given)).toBeUndefined()
})

test("a patch with a repaired size goes out whole, and once for each revision", async () => {
  const { tried, run } = trial(() => ({}), true)
  expect(await run(body + caller)).toBeUndefined()
  expect(await run(body + caller)).toBeUndefined()
  expect(await run(body + caller, "new")).toBeUndefined()
  expect(tried).toEqual([body + caller, body + caller])
  expect(await trial(() => ({ integrated: "rev" }), true).run(body)).toEqual({ job: "child", rest: "" })
})

test("a supported repair import that finishes the target gets ordinary whole-patch match review", async () => {
  const j = new Journal(":memory:")
  try {
    const job = { source: "src/target.cpp", unit: "demo", symbol: "target" }
    const id = j.start(job), support = "Trace all callers.", patch = header + body + caller
    const falls = [{ unit: "demo", function: "other", from: 90, to: 89.91, bytes: 0, change: "code" }]
    const seen: Input[] = []
    const box = { name: "private", exec: () => Effect.succeed("source"), gc: (args: string[]) => {
      expect(args.slice(-2)).toEqual(["--support", support])
      return Effect.succeed(JSON.stringify({ status: "passed", parts_measured: true, frame_parts: [], patch, score_before: 90, score_after: 100,
        reasons: [], falls, repair: true }))
    } }
    const { checkFinish } = tools(job, id, j, box, {
      firstDiff: [], writing: false, budgetMs: 10, deadline: 0, repeats: 0
    }, async input => {
      seen.push(input)
      return { text: JSON.stringify({ verdict: "natural", lines: [], why: "All callers checked." }), usage: emptyUsage() }
    }, () => {}, { facts: scriptedFacts, repair: true, importSupport: support, second: async input => {
      expect(input).toEqual(seen[0])
      return { text: JSON.stringify({ verdict: "natural", lines: [], why: "Repair verified." }), usage: emptyUsage() }
    } })
    await Effect.runPromise(checkFinish("Shared edit", true, true))
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ patch, support: { claim: support }, facts: { falls } })
    expect(seen[0].repair).toBeUndefined()
    const saved = j.export(id)!.result.check
    expect(saved).toMatchObject({ patch, score_after: 100, fresh: true, support, falls, review: { verdict: "natural" } })
    expect(saved.repair).toBeUndefined()
  } finally { j.db.close() }
})
