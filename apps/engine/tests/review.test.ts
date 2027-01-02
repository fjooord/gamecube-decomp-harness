import { expect, test } from "bun:test"
import { Effect } from "effect"
import { checkFacts, forJudge, unsupportedEdits, type Report } from "../facts"
import { classify, review, reviewInput, type Input } from "../review"
import { reviewPair } from "../pair"
import { Journal } from "../store"
import { tools } from "../tools"
import { Reader } from "../view/reader"
import { emptyUsage } from "../gateway"

const job = { symbol: "tick", source: "timer.cpp", unit: "timer" }
const why = "The value has no consumer."
const forced = { class: "trick" as const, lines: ["int spare = count;"], why, hint: "Check whether the saved count is ever read." }

const fake = { file: "timer.cpp", lines: [5, 6], without: "stack only", clearFake: true, complete: true,
  made: [{ form: "Clock::reset", map: true }, { form: "Clock::getTicks", map: false }] }
const report = (...rows: object[]): Report => ({
  job: "one", symbol: job.symbol, source: job.source, revision: "abc", scoreAfter: 100,
  state: "stack only", frameOnly: true, stackOnly: true, exactByPlace: true, orderOnly: false,
  calls: [], wrongSlots: [], forms: [], alternatives: { tried: 0, exact: [] }, relocations: { tried: 0, exact: [] },
  edits: { rows, complete: true }
})
const passed = { status: "passed" as const, parts_measured: true, frame_parts: [], patch: "candidate", score_before: 99, score_after: 100, reasons: [] }
async function assess(facts?: Report, options: {
  support?: string; evidence?: string[]; verified?: string[]; trick?: boolean; partLine?: number
} = {}) {
  const part = options.partLine && { id: "a", file: job.source, line: options.partLine, hunk: "+start()", moves: 1, exact: [] }
  const measured = part ? { ...passed, frame_parts: [part] } : passed
  const supported = { class: "supported", why: "Existing contract.", lines: [], hint: "",
    frame_parts: [{ id: "a", fact: "Original signature returns bool", where: "timer.hpp:23" }] }
  const j = new Journal(":memory:")
  try {
    const id = j.start(job)
    const requests: Input[] = []
    const box = { name: "worker", exec: () => Effect.succeed("source"),
      gc: () => Effect.succeed(JSON.stringify({ ...measured, repair: true, support: "forged", allow: { by: "worker" }, evidence: options.evidence })) }
    const { customTools } = tools(job, id, j, box, {
      firstDiff: [], writing: false, budgetMs: 10, deadline: 10, repeats: 0
    }, async input => {
      requests.push(input)
      const decision = options.trick ? forced : part ? supported : { class: "plausible", why: "Checked.", lines: [], hint: "" }
      return { text: JSON.stringify(decision), classified: true, usage: emptyUsage() }
    }, () => {}, {
      second: async () => part ? { text: JSON.stringify(supported), classified: true, usage: emptyUsage() }
        : { text: JSON.stringify({ verdict: "natural", why: "Second opinion.", lines: [] }), usage: emptyUsage() },
      facts: () => Effect.succeed(facts),
      recheckPatch: () => Effect.succeed(JSON.stringify({ ...measured, allow: { by: "worker" }, evidence: options.verified ?? options.evidence })),
      ...(options.support && { importSupport: options.support })
    })
    const finish = customTools.find(t => t.name === "finish")!
    const raw = await finish.execute({ reason: "Try the change." }, new AbortController().signal)
    const answer = raw === "Coding is over." ? raw : JSON.parse(raw)
    const row = new Reader(j.db).read().rows[0]
    return { answer, requests, data: j.export(id)!, row }
  } finally { j.db.close() }
}

test("a worker cannot grant itself permission to lose a match", async () => {
  const { answer, requests, data } = await assess(report(fake))
  expect(requests[0]).not.toHaveProperty("allow")
  expect(answer).not.toHaveProperty("allow")
  expect(data.checks[0]).not.toHaveProperty("allow")
})

test("a stack-only site stays visible without overruling another use of the same helper", async () => {
  const code = { ...fake, lines: [9, 9], without: "instructions", clearFake: false }
  const facts = report(code, ...Array(11).fill({ without: "stack only", complete: true }), fake)
  const { answer, requests, row } = await assess(facts)
  expect(requests).toHaveLength(1)
  const edits = requests[0].facts?.edits
  expect(edits?.rows[0]).toEqual(fake)
  expect(edits?.summaries).toEqual(["timer.cpp:9 | tick | instructions"])
  expect(answer).toMatchObject({ status: "passed", review: { verdict: "natural", class: "plausible" } })
  expect(row).toMatchObject({ verdict: "natural", judgeClass: "plausible" })
  expect(row.reviewBy).toBeUndefined()
})

test("the reviewer can still refuse a flagged helper in another file", async () => {
  const side = { ...fake, side: true, complete: true, file: "actor.cpp", target: "nothing changes",
    without: "other functions", made: [{ form: "MActor::resetFrameRate", map: false }],
    others: [{ unit: "actor", function: "startAnimation", without: "stack only", score: 99.8 }], othersCount: 1 }
  const sound = { file: "timer.cpp", without: "instructions", dead: false, clearFake: false }
  const group = { ...side, group: "repeated", places: [sound, side] }
  const facts = report(sound, ...Array(12).fill({ without: "stack only" }), group, side)
  const { answer, requests, row, data } = await assess(facts, { trick: true })
  expect(requests).toHaveLength(1)
  expect(requests[0].facts?.edits?.rows.slice(0, 2)).toEqual([group, side])
  expect(answer).toMatchObject({ status: "clue", verdict: "nudge", why, lines: forced.lines, hint: forced.hint })
  expect(data.clues).toMatchObject([{ why, attempt: 1 }])
  expect(row).toMatchObject({ verdict: "nudge", judgeClass: "trick", hint: forced.hint })
  expect(row.reviewBy).toBeUndefined()
})

test("the judge sees every dead site beside uses of the same form that affect code", async () => {
  const dead = { file: "timer.cpp", lines: [5, 5], without: "nothing changes", side: true, dead: true, complete: true }
  const invented = { ...dead, made: fake.made }
  const registers = { ...invented, dead: false, file: "b.cpp", without: "registers" }
  const group = { ...registers, file: "a.cpp", lines: [2, 4], group: "repeated", target: "registers",
    others: [{ function: "start", without: "instructions" }] }
  const { requests } = await assess(report(registers, invented, ...Array(12).fill(dead), group, registers,
    { ...invented, lines: [29, 29] }))
  expect(requests).toHaveLength(1)
  expect(requests[0].facts?.edits?.sites).toEqual({
    "Clock::getTicks": { dead: ["timer.cpp:5", "timer.cpp:29"], instructions: ["a.cpp:2 (group)"], registers: ["b.cpp:5"] }
  })
  expect((await assess(report(invented))).requests[0].facts?.edits?.sites).toEqual({
    "Clock::getTicks": { dead: ["timer.cpp:5"] }
  })
  const cleanup = await assess(report(dead))
  expect(cleanup.requests[0].facts?.edits).not.toHaveProperty("sites")
  expect(cleanup.requests[0].facts?.edits?.rows).toEqual([dead])
  expect(cleanup.requests[0].facts?.guide?.dead).toContain("That alone is no fake.")
  for (const facts of [report({ ...dead, made: [{ form: "Clock::reset", map: true }] }),
    report({ ...invented, cosmetic: true }), report({ ...invented, complete: false }),
    report({ ...fake, unmeasuredUsers: true })])
    expect((await assess(facts)).requests).toHaveLength(1)
})

test("the judge gets a line for every omitted edit with stack differences first", () => {
  const rows = [
    { file: "one.cpp", lines: [4, 4], side: true, enclosing: ["Clock::start"], without: "instructions" },
    { file: "two.cpp", lines: [7, 9], side: true, without: "other functions", target: "nothing changes",
      others: [{ function: "Clock::stop", without: "stack only" }] },
    { file: "three.cpp", lines: [1, 1], side: true, dead: true, enclosing: ["Clock::read"], without: "nothing changes" }
  ]
  const { edits } = forJudge(report(...Array(12).fill(fake), ...rows))
  expect(edits.rows).toHaveLength(12)
  expect(edits.summaries).toEqual(["two.cpp:7-9 | Clock::stop | stack only | side",
    "one.cpp:4 | Clock::start | instructions | side", "three.cpp:1 | Clock::read | nothing changes | side | dead"])
})

test("a regression in an unfinished function cannot count as support at any site", () => {
  const dead = { ...fake, dead: true, clearFake: false, without: "nothing changes" }
  const loss = { ...dead, dead: false, file: "lost.cpp", without: "instructions", helps: false }
  const mixed = { ...loss, file: "mixed.cpp", helps: true, target: "registers",
    others: [{ function: "start", without: "instructions", helps: false }] }
  const { edits, guide } = forJudge(report(dead, ...Array(12).fill(fake), loss, mixed))
  expect(edits.sites).toEqual({ "Clock::getTicks": { dead: ["timer.cpp:5"], registers: ["mixed.cpp:5"] } })
  expect(edits.summaries).toContain("lost.cpp:5-6 | tick | instructions (nearer without this edit)")
  expect(edits.summaries).toContain("mixed.cpp:5-6 | start | instructions (nearer without this edit), registers")
  expect(guide.helps).toContain("That result is no support for the edit.")
  expect(forJudge(report(mixed)).edits.rows[0]).toEqual(mixed)
  expect(forJudge(report(dead)).guide).not.toHaveProperty("helps")
})

test("a supported import goes to the judge even when a row is marked clearFake", async () => {
  const { requests } = await assess(report(fake), { support: "Check the other caller." })
  expect(requests[0].support?.claim).toBe("Check the other caller.")
})

test("the judge gets the clean check when a worker claims proof beyond the display limit", async () => {
  for (const proof of ["1 edit puts 3 wrong places of tick right at once (+4, +4, +8 bytes), after 20 tries a wrong edit does as well once in 68",
    "Shared by many functions: 11 of 28 functions with a wrong place come right by place (6 without copies)"]) {
    const evidence = [...Array(12).fill("other"), proof]
    const { requests } = await assess(report(fake), { evidence, verified: ["Clean check."] })
    expect(requests).toHaveLength(1)
    expect(requests[0].facts?.evidence).toEqual(["Clean check."])
  }
})

test("a single read warns the judge only for a stack difference", async () => {
  const { requests } = await assess(report({ ...fake, clearFake: false, oneUseLocal: ["ticks"] },
    { without: "code", oneUseLocal: ["total"] }))
  expect(requests[0].facts?.edits?.warnings).toEqual(["ticks is read once, and without it only the stack differs."])
})

test("a single read warning names the affected function when only one effect is stack-only", () => {
  const row = { without: "other functions", target: "instructions", oneUseLocal: ["ticks"],
    others: [{ function: "Clock::start", without: "stack only" }] }
  expect(forJudge(report(row)).edits.warnings).toEqual(["ticks is read once, and without it only the stack differs in Clock::start."])
  expect(forJudge(report({ ...row, target: "stack only" })).edits.warnings)
    .toEqual(["ticks is read once, and without it only the stack differs."])
  expect(forJudge(report({ ...row, target: "stack only", others: [{ function: "start", without: "instructions" }] })).edits.warnings)
    .toEqual(["ticks is read once, and without it only the stack differs in tick."])
})

test("missing, empty or incomplete measurements keep the patch away from both judges", async () => {
  for (const [facts, reason] of [[undefined, "facts tool disabled"], [report(), "empty edit report"],
    [{ ...report(), edits: { complete: false, reason: "time limit", rows: [fake] } }, "time limit"]] as const) {
    const { requests, answer, data } = await assess(facts, { evidence: ["Keep the scorer's evidence."] })
    expect(requests).toBeEmpty()
    expect(data.reviews).toBeEmpty()
    expect(answer).toMatchObject({ status: "rejected", reasons: ["Missing review facts: " + reason] })
  }
  expect((await assess(report({ without: "stack only" }))).requests[0].facts).not.toHaveProperty("missing")
})

test("a class determines the verdict, and only a trick supplies forced lines and a hint", () => {
  for (const grade of ["supported", "plausible"]) {
    const clean = { class: grade, lines: [], why: "The old count is read after the write.", hint: "" }
    expect(classify(JSON.stringify(clean))).toMatchObject({ class: grade, verdict: "natural", why: clean.why })
    expect(classify(JSON.stringify({ ...clean, lines: forced.lines }))).toBeUndefined()
    expect(classify(JSON.stringify({ ...clean, hint: forced.hint }))).toBeUndefined()
  }
  expect(classify(JSON.stringify(forced))).toEqual({ ...forced, verdict: "nudge" })
  for (const invalid of [{ lines: [] }, { lines: [" "] }, { hint: "  " }, { why: "" }, { verdict: "natural" }, { class: "maybe" }])
    expect(classify(JSON.stringify({ ...forced, ...invalid }))).toBeUndefined()
})

test("plausible instruction work can pass but either reader holds an unproved frame choice", async () => {
  const base = reviewInput(job, "+if (ready)", "claim", "before", "after")
  const part = { id: "a", file: job.source, line: 4, hunk: "+if (ready)", moves: 1, exact: [] }
  const proof = [{ id: part.id, fact: "Original signature returns bool", where: "timer.hpp:23" }]
  for (const reader of ["first", "second"] as const) {
    const assess = (input: Input, grade = "plausible") => Effect.runPromise(review(input, async () => ({
      classified: true, usage: emptyUsage(), text: JSON.stringify({ class: grade, lines: [], hint: "",
        why: "Checked.", frame_parts: input.frame_parts && proof })
    }), () => {}, undefined, reader))
    const stack = { ...base, stackOnly: true }
    const mixed = { ...base, stackOnly: false, frame_parts: [part] }
    expect(await assess(stack)).toMatchObject({ verdict: "unsure", class: "uncertain" })
    expect(await assess(mixed)).toMatchObject({ verdict: "unsure", frame_parts: proof })
    expect(await assess(mixed, "supported")).toMatchObject({ verdict: "natural", frame_parts: proof })
    expect(await assess({ ...base, stackOnly: false })).toMatchObject({ verdict: "natural", class: "plausible" })
    const gain = { ...stack, codeGain: { before: 3, after: 1, description: "Caller improved." } }
    expect(await assess(gain)).toMatchObject({ verdict: "natural" })
    expect(await assess({ ...gain, frame_parts: [part] })).toMatchObject({ verdict: "unsure" })
  }
})

test("a legacy natural reply cannot bypass stack support on either reader", async () => {
  const base = reviewInput(job, "+copy", "claim", "before", "after")
  const part = { id: "a", file: job.source, line: 4, hunk: "+copy", moves: 1, exact: [] }
  for (const reader of ["first", "second"] as const) {
    const legacy = (input: Input, grade?: string) => Effect.runPromise(review(input, async () => ({
      usage: emptyUsage(), text: JSON.stringify({ verdict: "natural", class: grade, lines: [], why: "Checked." })
    }), () => {}, undefined, reader))
    for (const grade of ["plausible", undefined]) {
      expect((await legacy({ ...base, stackOnly: true }, grade)).verdict).toBe("unsure")
      expect((await legacy({ ...base, frame_parts: [part] }, grade)).verdict).toBe("unsure")
      expect((await legacy(base, grade)).verdict).toBe("natural")
    }
    expect((await legacy({ ...base, stackOnly: true }, "supported")).verdict).toBe("natural")
  }
})

test("two passes cannot clear an exact patch with an unmeasured stack edit and no compiler frame parts", async () => {
  const code = { ...fake, without: "instructions", clearFake: false }
  for (const row of [{ ...fake, complete: false }, { ...fake, unmeasuredUsers: true },
    { ...code, unmeasuredUsers: true, others: [{ without: "stack only" }] }]) {
    const result = await assess(report(...Array(13).fill(code), row))
    expect(result.row.verdict).toBe("held")
  }
  // A list truncated for display does not imply an unmeasured edit.
  expect((await assess(report({ ...fake, othersCount: 20, others: [] }))).row.verdict).toBe("natural")
})

test("support for one frame edit cannot cover a second unmeasured edit", async () => {
  const header = { ...fake, lines: [5, 5], unmeasuredUsers: true, clearFake: false }
  const check = async (row: object, partLine: number) => (await assess(report(row), { partLine })).row.verdict
  expect(await check(header, 5)).toBe("natural")
  expect(await check(header, 9)).toBe("held")
  expect(await check({ ...header, file: "other.hpp" }, 5)).toBe("held")
  expect(await check({ ...header, complete: false }, 5)).toBe("held")
  expect(await check({ ...header, lines: [5, 7] }, 5)).toBe("held")
  expect(await check({ ...header, group: "dependent" }, 5)).toBe("held")
})

test("the CLI cannot bypass classification with a legacy natural answer", async () => {
  const input = reviewInput(job, "+int spare = count;", "claim", "before", "after")
  const unreadable: number[] = []
  const usage = { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 }
  const result = await Effect.runPromise(review(input, async () => ({
    classified: true, usage, text: JSON.stringify(unreadable.length ? forced : { verdict: "natural", lines: [], why })
  }), () => {}, n => unreadable.push(n)))
  expect(unreadable).toEqual([1])
  expect(result).toMatchObject({ ...forced, verdict: "nudge", attempt: 2 })
})

test("only real exact test edits from this job and version reach the judge", () => {
  const journal = new Journal(":memory:")
  try {
    const id = journal.start(job)
    const patch = "--- a/timer.cpp\n+++ b/timer.cpp\n@@ -2 +2 @@\n context\n-count\n+total\n"
    const save = (jobId: string, commit: string, score: number, decided_by: string, change: string) => {
      const result = { id: "private label", commit, score, decided_by, error: null, ms: 1 }
      journal.test(jobId, "private idea", "private expectation", change, result)
    }
    save(journal.start(job), "a", 100, "real", "+other job")
    save(id, "b", 100, "real", "+old checkout")
    save(id, "a", 100, "blood", "+unconfirmed")
    save(id, "a", 99, "real", "+near")
    save(id, "a", 100, "real", patch)
    save(id, "a", 100, "real", patch)
    const input = reviewInput(job, "", "", "", "", [], undefined, journal.exactTests(id, "a"), true)
    expect(input.stackOnly).toBe(true)
    expect(input.exactTests).toEqual(["+++ b/timer.cpp\n@@ -2 +2 @@\n-count\n+total"])
    expect(journal.exactTests(id)).toEqual([])
  } finally { journal.db.close() }
})

test("a long exact edit cannot hide a second file, and shorter edits still fit", () => {
  const full = "--- a/include/access.h\n+++ b/include/access.h\n@@ -1 +1,2 @@\n-int value();\n+int value();\n+//" +
    " context".repeat(170) + "\n--- a/src/tick.cpp\n+++ b/src/tick.cpp\n@@ -1 +1 @@\n-tick();\n+tick(1);"
  const edits = Array.from({ length: 9 }, (_, i) => "+tick(" + i + ");")
  const input = reviewInput(job, "", "", "", "", [], undefined, [full, full, ...edits])
  expect(input).toMatchObject({ exactTests: edits.slice(0, 8), exactTestsOmitted: 2 })
})

test("exact alternatives and placements are always complete and count all omissions", () => {
  const short = { label: "raw field", change: "+x", worse: 0 }
  const probe = { tried: 5, exact: [{ ...short, change: "x".repeat(401) }, short, short, short, short] }
  const input = forJudge({ job: "one", symbol: "tick", source: "timer.cpp", scoreAfter: 100, revision: "abc",
    state: "stack only", frameOnly: false, stackOnly: true, exactByPlace: true, orderOnly: false,
    calls: [], wrongSlots: [], forms: [], alternatives: probe, relocations: probe })
  for (const hits of [input.alternatives, input.relocations])
    expect(hits).toMatchObject({ matches: 5, omitted: 2, examples: [short, short, short] })
})

test("the judge sees stack-only edits first and only counts from before the run", () => {
  const probe = { tried: 0, exact: [] }
  const rows = [...Array.from({ length: 12 }, (_, i) => ({ i, without: "code" })),
    { i: 12, without: "stack only" }, { i: 13, target: "stack only" }]
  const facts = forJudge({ job: "one", symbol: "tick", source: "timer.cpp", scoreAfter: 100, revision: "abc",
    state: "order", frameOnly: false, stackOnly: false, exactByPlace: false, orderOnly: false,
    calls: [{ origin: "changed this run", candidates: 909 }], wrongSlots: [], edits: { complete: true, rows },
    forms: [{ form: "getX()", people: 0, peopleAny: 0, onlyThisRun: true, file: 909, sameClass: 909, game: 909 },
      { form: "getY()", game: 909 }], alternatives: probe, relocations: probe })
  const text = JSON.stringify(reviewInput(job, "", "", "", "", [], facts))
  const shown = JSON.parse(text).facts
  expect(shown.edits).toMatchObject({ complete: true, omitted: 2, rows: [...rows.slice(12), ...rows.slice(0, 10)] })
  expect(shown.edits.summaries).toHaveLength(2)
  expect(shown.forms).toEqual([{ form: "getX()", people: 0, peopleAny: 0, onlyThisRun: true }, { form: "getY()" }])
  expect(shown.calls).toEqual([{ origin: "changed this run" }])
  expect(shown.guide.onlyThisRun).toContain("no independent support")
  expect(text).not.toContain("909")
})

test("scorer facts omit whole messages, count each omission and preserve earlier image support", () => {
  const items = Array.from({ length: 15 }, (_, i) => "source.cpp:" + i + ": raw field read")
  const warnings = ["x".repeat(2401), ...items]
  const evidence = ["x".repeat(1200), "y".repeat(1200), "order supported"]
  expect(checkFacts({ warnings, evidence })).toEqual({ warnings: items.slice(0, 12), warningsOmitted: 4,
    evidence: [evidence[0], evidence[2]], evidenceOmitted: 1 })
  expect(checkFacts({})).toEqual({})
  expect(reviewInput(job, "", "", "", "")).not.toHaveProperty("facts")
})

test("the judge sees every listed fall beside the counts and chance, even without a facts kit", () => {
  const falls = Array.from({ length: 14 }, (_, i) =>
    ({ unit: "game", function: "frame" + i, from: 99.9, to: 99.8, bytes: 4 }))
  const evidence = ["11 exact, 5 nearer, 14 farther. Chance after 120 tries is 0.01."]
  const facts = checkFacts({ falls, evidence })
  expect(reviewInput(job, "", "", "", "", [], facts).facts).toEqual({ falls, evidence })
})

test("finished examples reach the judge with the edit and do not determine the verdict", async () => {
  const form = { form: "getTicks()", receiver: "self", access: "read", operation: "return", useCount: 1 } as const
  const hit = { ...form, file: "timer.cpp", line: 21, function: "Clock::step", percent: 100 as const, start: 20,
    source: "{\n  return getTicks();\n}" }
  const edit = { without: "stack only", complete: true, precedents: [hit], searched: { queries: [{ ...form, finished: 1, unfinished: 0, unscored: 0 }] } }
  const absent = { ...edit, precedents: [], searched: { queries: [{ ...form, finished: 0, unfinished: 2, unscored: 1 }] } }
  const { requests } = await assess(report(edit, absent))
  expect(requests).toHaveLength(1)
  expect(requests[0].facts?.edits?.rows).toEqual([edit, absent])
  expect(requests[0].facts?.guide?.precedents).toContain("inconclusive")
  const bad = { ...edit, precedents: [{ ...hit, percent: 99.9 }] }
  const over = { ...edit, precedents: Array(6).fill(hit) }
  for (const row of [bad, over, { ...edit, searched: { queries: ["unreadable"] } }]) {
    const shown = forJudge(report(row))
    expect(shown.edits.rows).toEqual([{ without: "stack only", complete: true }])
    expect(shown.guide).not.toHaveProperty("precedents")
  }
  expect(forJudge(report({ without: "instructions" })).guide).not.toHaveProperty("precedents")
})

test("code right measures a dependent helper together and names any separable edit with no code benefit", () => {
  const helper = { id: "12345678", file: "timer.h", line: 3, hunk: "+inline void tick();", effect: "code", proves: ["perform"] } as const
  const declaration = { file: "timer.h", lines: [3, 3], complete: true, without: "does not compile" }
  const call = { file: "timer.cpp", lines: [7, 7], complete: true, without: "stack only" }
  const measured = report(call, { ...declaration, group: "dependent", places: [declaration, call],
    requiresGroup: [declaration], without: "instructions", helps: true })
  expect(unsupportedEdits(measured, [helper])).toEqual([])
  for (const effect of ["none", "map", "frame", "code"] as const) {
    const extra = { ...helper, file: "timer.cpp", line: 8, hunk: "+padding();", effect, proves: [] }
    const issues = unsupportedEdits(measured, [...Array(15).fill(helper), extra])
    expect(issues).toHaveLength(1)
    expect(issues[0]).toContain("timer.cpp:8")
    expect(issues[0]).toContain("+padding();")
  }
  for (const r of [undefined, report(), report({ ...call, complete: false }), report({ ...call, unmeasuredUsers: true }),
    { ...measured, edits: { complete: false, rows: [call] } }])
    expect(unsupportedEdits(r, [helper])).not.toBeEmpty()
  expect(unsupportedEdits(measured, undefined)).not.toBeEmpty()
  expect(unsupportedEdits(measured, [])).not.toBeEmpty()
})

test("both readers see the line tags, while the journal keeps the unmarked patch", async () => {
  const patch = "@@ -1,2 +1,2 @@\n-raw = value;\n+set(value);\n keep();"
  const input = reviewInput(job, patch, "claim", "", "", [], forJudge({
    ...report(), lineOrigins: [[2, "d2e390c730b38afaee486b1649b033707992e576"], [3, "people"]]
  }))
  const j = new Journal(":memory:")
  try {
    const id = j.start(job)
    const seen: Input[] = []
    const read = async (question: Input) => {
      seen.push(question)
      return { text: JSON.stringify({ verdict: "natural", why: "Checked.", lines: [] }), usage: emptyUsage() }
    }
    await Effect.runPromise(reviewPair(input, read, read, j, id, { ...passed, patch }, () => {}))
    expect(seen).toHaveLength(2)
    expect(seen[1]).toEqual(seen[0])
    expect(seen[0].patch).toBe("@@ -1,2 +1,2 @@\n-raw = value;  [a worker's line d2e390c730]\n+set(value);  [people's own line]\n keep();")
    expect(seen[0].facts).not.toHaveProperty("lineOrigins")
    expect(input.patch).toBe(patch)
    const row = j.db.query<{ patch: string }, [string]>(
      "SELECT data->>'$.patch' patch FROM event WHERE job=? AND kind='review-pending'").get(id)
    expect(row?.patch).toBe(patch)
  } finally { j.db.close() }
})

test("a judge quoting tagged lines returns the original text to the worker and journal", async () => {
  const patch = "-raw = value;\n+  set(value);\n+other();"
  const input = reviewInput(job, patch, "claim", "", "", [], forJudge({
    ...report(), lineOrigins: [[1, "d2e390c730b38afaee486b1649b033707992e576"], [2, "people"]]
  }))
  const result = await Effect.runPromise(review(input, async reading => ({
    text: JSON.stringify({ ...forced, lines: reading.patch.split("\n") }), classified: true, usage: emptyUsage()
  }), () => {}))
  expect(result.lines).toEqual(patch.split("\n"))
})
