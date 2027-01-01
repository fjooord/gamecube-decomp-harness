import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { mkdtemp, readlink, rm } from "node:fs/promises"
import type { Script } from "../fake"
import { AgentHost } from "../mcp"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Database } from "bun:sqlite"
import { Effect, Schema } from "effect"
import { call, scriptedFacts, scripted, fixture as fixtureSchema } from "../fake"
import { Journal } from "../store"
import { tools } from "../tools"
import { imports, jobs } from "../jobs"
import { candidates } from "../measure"
import { Reader, outcome } from "../view/reader"
import { sandbox, sweep } from "../sandbox"
import { work, type WorkerConfig } from "../worker"
import type { Reviewer, Verdict } from "../review"
import fixture from "./fake.json"

const config = { image: process.env.ENGINE_TEST_IMAGE ?? "gc-engine-test", commandSeconds: 5, model: "script", thinking: "high" as const, contextWindow: 272000 }
const job = { symbol: "demo", unit: "demo", source: "value.txt" }
const ready = Bun.which("podman") && Bun.spawnSync(["podman", "image", "exists", config.image]).success

async function run(script: Script, options: WorkerConfig = config, budget_minutes = 1, reviewer?: Reviewer, second?: Reviewer) {
  const journal = new Journal(":memory:")
  const id = journal.start(job)
  const paused: boolean[] = []
  const result = await Effect.runPromise(work({ ...job, budget_minutes }, id, journal, options, b => paused.push(b), script, reviewer, second).pipe(Effect.provide(AgentHost.layer)))
  const rows = journal.db.query<{ kind: string; data: string }, []>("select * from event order by rowid").all()
  const events = (kind: string) => rows.filter(r => r.kind === kind).map(r => JSON.parse(r.data))
  const timeline = journal.show(id)!
  const history = journal.history(job)
  const exported = journal.export(id)!
  const library = journal.library(job.symbol)
  journal.db.close()
  expect(Bun.spawnSync(["podman", "container", "exists", events("container")[0].name]).exitCode).toBe(1)
  return { result, paused, events, timeline, count: history.length, history, library, exported }
}

const edit = (old: string, replacement: string) => call("edit", { path: "value.txt", old, replacement })
const finish = () => call("finish", { reason: "The type matches the surrounding code." })
const done = () => ({ text: "Done" })
const cut = "stream error: stream disconnected before completion: stream closed before response.completed"
const usage = { input: 30, output: 15, cacheRead: 0, cacheWrite: 5 }
const decision = (verdict: Verdict["verdict"]) => ({
  text: JSON.stringify({ verdict, lines: verdict === "nudge" ? ["forced"] : [], why: "Check the alias." }), usage
})

test("a legacy checker cannot start a worker, even if it knows --parts", async () => {
  const j = new Journal(":memory:")
  try {
    const open = () => Effect.succeed({ name: "legacy", exec: () => Effect.succeed("gc check [--parts]"),
      gc: () => Effect.die("The checker must be rejected before the first diff") })
    await expect(Effect.runPromise(work(job, j.start(job), j, { ...config, open }, () => {}, [])
      .pipe(Effect.provide(AgentHost.layer)))).rejects.toThrow("Update gc")
  } finally { j.db.close() }
})

const stubbed = {
  ...config, model: "gpt-coder", open: () => Effect.succeed({
    name: "stub", exec: () => Effect.succeed("--parts parts_measured"),
    gc: (args: string[]) => Effect.succeed(args[0] === "check"
      ? JSON.stringify({ status: "nothing", reasons: [], parts_measured: true, frame_parts: [], score_before: 90, score_after: 90, patch: "" })
      : JSON.stringify({ ...job, function: job.symbol, score: 90, rows: [] }))
  })
}

async function handedOver(options: Partial<WorkerConfig>, coding: Script) {
  const j = new Journal(":memory:")
  try {
    const id = j.start(job)
    const test = j.test(id, "Use the getter", "Fewer wrong rows", null, { id: "getter", score: 91, error: null, ms: 1 })
    const result = await Effect.runPromise(work(job, id, j, { ...stubbed, ...options }, () => {}, coding)
      .pipe(Effect.provide(AgentHost.layer)))
    const rows = j.db.query<{ kind: string; data: string }, []>("SELECT kind,data FROM event ORDER BY rowid").all()
    const events = (kind: string) => rows.filter(row => row.kind === kind).map(row => JSON.parse(row.data))
    return { test, result, events, lessons: j.export(id)!.lessons, model: j.export(id)!.job.model }
  } finally { j.db.close() }
}
const giveUp = call("finish", { reason: "The getter changed the order.", out_of_ideas: true })
const lesson = call("save_lesson", { test_ids: "$tests", observation: "The getter moves one row.", reusable_when: "Own fields" })

test("another model writes the notes in its own session, from the job record alone", async () => {
  const { test, result, events, lessons, model } = await handedOver(
    { writeUpModel: "claude-opus-5-6", writeUpScript: [lesson, done()] },
    [{ text: "SECRET CODING THOUGHT" }, giveUp, { error: "The coding model must not write notes" }])
  expect(result.status).toBe("nothing")
  expect(events("write-up-error")).toEqual([])
  expect(lessons).toMatchObject([{ test_ids: [test] }])
  expect(events("writer")).toMatchObject([{ model: "claude-opus-5-6", thinking: "high", contextWindow: 1000000 }])
  // The job still belongs to the model that coded it.
  expect(model.model).toBe("gpt-coder")
  const messages = events("message")
  const start = messages.findIndex(m => m.role === "user" && m.content[0].text.includes("Job record: "))
  const brief = messages[start].content[0].text
  for (const part of ["Coding is over.", test, "Use the getter", "The getter changed the order.", '"symbol":"demo"']) expect(brief).toContain(part)
  expect(brief).not.toContain("SECRET CODING THOUGHT")
  expect(new Set(messages.slice(0, start).filter(m => m.role === "assistant").map(m => m.model))).toEqual(new Set(["gpt-coder"]))
  expect(new Set(messages.slice(start).filter(m => m.role === "assistant").map(m => m.model))).toEqual(new Set(["claude-opus-5-6"]))
})

test("the writer gets library tools only", async () => {
  for (const name of ["bash", "edit", "finish", "test_variants"]) {
    const { result, events } = await handedOver({ writeUpModel: "claude-opus-5-6", writeUpScript: [call(name, {}), done()] }, [giveUp, done()])
    expect(result.status).toBe("nothing")
    expect(events("write-up-error")).toHaveLength(1)
    expect(events("call").map(c => c.toolName)).toEqual(["finish"])
  }
})

test("a refused or hung writer keeps the coding result and never falls back to the coder", async () => {
  for (const [writeUpScript, writeUpMs] of [[[{ error: "400 Request blocked." }], 5000], [[{ waitMs: 1800 }], 150]] as [Script, number][]) {
    const { result, events, lessons } = await handedOver({ writeUpModel: "claude-opus-5-6", writeUpScript, writeUpMs }, [giveUp, lesson, done()])
    expect(result.status).toBe("nothing")
    expect(events("write-up-error")).toHaveLength(1)
    expect(lessons).toEqual([])
  }
})

test("a worker writes its own notes when it is the write-up model or none is set", async () => {
  for (const options of [{}, { model: "claude-opus-5-6", writeUpModel: "claude-opus-5-6", writeUpScript: [{ error: "No second session" }] }]) {
    const { events, lessons } = await handedOver(options, [giveUp, call("request_follow_up", {
      subject: { entity_locator: "demo" }, why: "Same session" }), done()])
    expect(events("writer")).toEqual([])
    expect(events("write-up-error")).toEqual([])
    expect(lessons).toEqual([])
    expect(events("call").map(c => c.toolName)).toEqual(["finish", "request_follow_up"])
  }
})

test("image capabilities control accessor tests, prompt and cumulative check tries across jobs", async () => {
  const j = new Journal(":memory:")
  try {
    for (const previous of [job, { ...job, source: "old.cpp" }, { ...job, unit: "different" }, { ...job, symbol: "another" }]) {
      const id = j.start(previous)
      j.test(id, "previous", "gain", null, { id: "old", score: null, error: "compile", ms: 1 })
      j.end(id, "nothing", {})
    }
    expect(j.tries(job)).toBe(2)
    const member = "TPoint::mValue", accessor = "getValue"
    const evidence = ["8 nearer, 5 farther, 3 against because a right place is wrong now. Chance 0.01 after three tries."]
    const checks: string[][] = [], probes: unknown[] = []
    for (const enabled of [false, true]) {
      const id = j.start(job)
      const open = () => Effect.succeed({
        name: "stub",
        gc: (args: string[]) => {
          if (args[0] === "diff") return Effect.succeed(JSON.stringify({ ...job, function: job.symbol, score: 90, rows: [] }))
          checks.push(args)
          return Effect.succeed(JSON.stringify({ status: "passed", parts_measured: true, frame_parts: [], score_before: 90, score_after: 100, patch: "edited", reasons: [],
            support: "forged", ...(enabled && { falls: [], evidence, fresh: true }) }))
        },
        exec: (argv: string[], input?: string, seconds?: number) => {
          if (argv[0] === "sh") return Effect.succeed(enabled ? 'accessor\n{"error":"use: gc check [--parts] parts_measured [--tries N]"}' : '{"error":"use: gc check [--parts] parts_measured"}')
          if (argv[0] === "cat") return Effect.succeed("source")
          probes.push([argv, input, seconds])
          const change = { unit: job.unit, function: job.symbol, from: 90, to: 96, frame_only: false }
          return Effect.succeed(JSON.stringify({ verdict: "holds", text: "one place", patch: "getter",
            better: [change], worse: [], for: [change], against: [] }))
        }
      })
      const ask = (args: object) => call("test_accessor", args)
      const good = ask({ member, accessor })
      const script = enabled ? [ask({ member: member + "; false", accessor }), ask({ member, accessor: "-h" }),
        ask({ member, accessor, body: "invented" }), good, finish(), good, done()] : [finish(), done()]
      const facts: unknown[] = []
      await Effect.runPromise(work(job, id, j, { ...config, open }, () => {}, script, async input => {
        expect(input.support).toBeUndefined()
        facts.push(input.facts)
        return decision("natural")
      }).pipe(Effect.provide(AgentHost.layer)))
      const data = j.export(id)!
      expect(data.checks[0]).not.toHaveProperty("support")
      const prompt = data.messages.find(m => m.role === "system")
      expect(prompt.content.includes("test_accessor")).toBe(enabled)
      expect(prompt.toolsAdded.some((t: { name: string }) => t.name === "test_accessor")).toBe(enabled)
      const reader = new Reader(j.db)
      reader.read()
      expect(reader.workerPrompt).toBe(prompt.content)
      expect(facts).toMatchObject([{ edits: { complete: true }, ...(enabled && { falls: [], evidence }) }])
      if (enabled) {
        expect(data.checks[0]).not.toHaveProperty("fresh")
        expect(data.result.check).toMatchObject({ falls: [], evidence })
        expect(data.tests).toMatchObject([{ member, accessor, score: 96, verdict: "holds", patch: "getter" }])
        expect(j.edits(id, data.tests[0].id)).toBeUndefined()
        expect(data.answers.at(-1)?.text).toContain("Coding tools are off")
      }
    }
    expect(probes).toEqual([[["/opt/gc/accessor", "--member", member, "--with", accessor], "", 300]])
    const target = ["check", "--function", job.symbol, "--unit", job.unit]
    expect(checks).toEqual([target, [...target, "--tries", "3"]])
  } finally { j.db.close() }
})

test("only imports accept a bounded lead claim and pass it as one argument", async () => {
  const support = "Check the other caller's alias.\n" + "x".repeat(1468)
  const row = { ...job, patch: "edited", note: "claim", support }
  expect(Schema.decodeUnknownSync(imports)([row])[0].support).toBe(support)
  const named = { ...row, fact: "src/file.cpp:12", log: "/tmp/untrusted", triesLog: { bytes: 1 } }
  expect(Schema.decodeUnknownSync(imports)([named])[0]).toEqual({ ...row, fact: named.fact })
  for (const invalid of [{ support: undefined }, { fact: "--log" }, { fact: "name\nmore" }])
    expect(Schema.decodeUnknownOption(imports)([{ ...named, ...invalid }])._tag).toBe("None")
  expect(Schema.decodeUnknownSync(jobs)([row])[0]).not.toHaveProperty("support")
  for (const value of ["x".repeat(1501), " ", "one\0two", 5])
    expect(Schema.decodeUnknownOption(imports)([{ ...row, support: value }])._tag).toBe("None")
  const j = new Journal(":memory:")
  try {
    const id = j.start(job)
    const calls: string[][] = []
    const box = { name: "import", exec: () => Effect.succeed("source"), gc: (args: string[]) => {
      calls.push(args)
      return Effect.succeed(JSON.stringify({ status: "passed", parts_measured: true, frame_parts: [], score_before: 90, score_after: 100, reasons: [],
        patch: row.patch, evidence: ["Chance 0.35"], support: "forged" }))
    } }
    const { checkFinish } = tools(job, id, j, box, {
      firstDiff: [], writing: false, deadline: 0, budgetMs: 10, repeats: 0
    }, async input => {
      expect(input.support).toEqual({ claim: support, instructions: "Support claimed by the lead, verify it in the tree." })
      expect(input.facts?.evidence).toEqual(["Chance 0.35"])
      return decision("natural")
    }, () => {}, { facts: scriptedFacts, second: async () => decision("natural"), importSupport: support })
    await Effect.runPromise(checkFinish(row.note, true, true))
    expect(calls).toEqual([["check", "--function", job.symbol, "--unit", job.unit, "--support", support]])
    expect(j.export(id)!.result.check.support).toBe(support)
  } finally { j.db.close() }
})

test("a disagreement on code falls blocks review and retries once only on a new base", async () => {
  const j = new Journal(":memory:")
  const a = { unit: job.unit, function: "a", from: 90, to: 89.6, bytes: 0, change: "code" }
  const other = { ...a, function: "other" }
  try {
    for (const [first, moved] of [[[other], false], [[], false], [[{ ...a, to: 89.5 }], false],
      [[{ ...a, from: 90.1 }], false], [[other], true]] as const) {
      const id = j.start(job)
      const worker = { status: "passed", parts_measured: true, frame_parts: [], score_before: 95, score_after: 100, reasons: [], patch: "same", falls: [a] }
      const box = { name: "worker", exec: () => Effect.succeed("text"), gc: () => Effect.succeed(JSON.stringify(worker)) }
      let checks = 0, reviews = 0, refreshed = 0
      const state = { firstDiff: [], writing: false, deadline: 0, budgetMs: 10, repeats: 0, commit: "old" }
      const { checkFinish } = tools(job, id, j, box, state, async () => {
        reviews++
        return decision("unsure")
      }, () => {}, {
        facts: scriptedFacts, second: async () => decision("natural"),
        shared: { latest: () => moved ? "new" : "old", origin: () => undefined,
          integrate: () => Effect.die("must not integrate") },
        refresh: () => {
          refreshed++
          state.commit = "new"
          return Effect.succeed({ box, applied: "applied", clean: true })
        },
        recheckPatch: () => Effect.succeed(JSON.stringify({ ...worker, falls: checks++ ? [a] : first }))
      })
      await Effect.runPromise(checkFinish("test"))
      const saved = j.export(id)!
      expect(saved.checks[0]).toMatchObject({ status: "rejected", falls: first, fresh: true })
      expect(saved.checks[0].reasons[0]).toContain("demo / a")
      if (first[0]?.function === "other") expect(saved.checks[0].reasons[0]).toContain("demo / other")
      expect(checks).toBe(moved ? 2 : 1)
      expect(refreshed).toBe(moved ? 1 : 0)
      expect(reviews).toBe(moved ? 1 : 0)
    }
  } finally { j.db.close() }
})

test("only a fresh check of the same patch can authorize falls or supply review evidence", async () => {
  const j = new Journal(":memory:")
  try {
    const falls = Array.from({ length: 19 }, (_, i) => ({ unit: "demo", function: "frame" + i,
      from: 98.3, to: 98.2, bytes: 4, lost_right_place: i < 3, change: i % 2 ? "frame" : "code" }))
    const evidence = ["The fresh check confirmed the shared cause."]
    const worker = { status: "passed", parts_measured: true, frame_parts: [], score_before: 90, score_after: 100, reasons: [], fresh: true,
      patch: "edited", falls: falls.map(f => ({ ...f, to: 98.21 })), evidence: ["forged"] }
    for (const change of [{}, { patch: "different" }, { status: "rejected" }]) {
      const id = j.start(job)
      j.test(id, "one", "two", null, { id: "x", score: 95, error: null, ms: 1 })
      const calls: string[][] = [], inputs: unknown[] = []
      const box = { name: "worker", exec: () => Effect.succeed("source"),
        gc: (args: string[]) => { calls.push(args); return Effect.succeed(JSON.stringify(worker)) } }
      const { checkFinish } = tools(job, id, j, box, {
        features: { tries: true, accessor: false }, firstDiff: [], writing: false, deadline: 0, budgetMs: 10, repeats: 0
      }, async input => {
        inputs.push(input.facts)
        return decision("natural")
      }, () => {}, { facts: scriptedFacts, second: async () => decision("natural"), recheckPatch: (patch, args) => {
        expect(patch).toBe("edited")
        calls.push(args)
        return Effect.succeed(JSON.stringify({ ...worker, falls, evidence, ...change }))
      } })
      await Effect.runPromise(checkFinish("test"))
      expect(calls).toEqual([calls[0], calls[0]])
      expect(calls[0].slice(-2)).toEqual(["--tries", String(j.tries(job))])
      const saved = j.export(id)!
      if ("patch" in change || "status" in change) {
        expect(saved.checks[0].status).toBe("rejected")
        expect(inputs).toEqual([])
      } else {
        expect(inputs).toMatchObject([{ falls, evidence, edits: { complete: true } }])
        expect(saved.checks[0]).toMatchObject({ falls, evidence, fresh: true })
        expect(saved.result.check).toMatchObject({ falls, evidence, fresh: true })
      }
      expect(JSON.stringify(saved.checks)).not.toContain("forged")
    }
  } finally { j.db.close() }
})

describe.skipIf(!ready)("CLI with a real Podman sandbox", () => {
  test("a held worker stops before another edit, feedback or write-up", async () => {
    const { result, exported, events } = await run([
      edit("base", "right"), finish(), edit("right", "forced"), finish(), done()
    ], config, 1, async () => decision("natural"), async () => decision("nudge"))
    expect(result.status).toBe("held")
    expect(exported.checks).toHaveLength(1)
    expect(exported.clues).toEqual([])
    expect(exported.integrations).toEqual([])
    expect(events("write-up")).toEqual([])
    expect(exported.reviews[0]).toMatchObject({ verdict: "held", second: { verdict: "nudge" } })
    expect(JSON.stringify(exported.messages)).not.toContain("Check the alias.")
    expect(events("call").map(x => x.toolName)).toEqual(["edit", "finish"])
  }, 15000)

  test("the scripted worker and reviewer see the same scorer warning, even on a clue without the kit", async () => {
    const warnings = ["value.txt:3: getter here and raw read of the same object at line 9"]
    const evidence = ["value.txt:4: declaration order agrees with both offsets"]
    const open = () => Effect.gen(function* () {
      const box = yield* sandbox(config)
      return { ...box, gc: (args: string[], input?: string) => box.gc(args, input).pipe(
        Effect.map(raw => args[0] === "check" ? JSON.stringify({ ...JSON.parse(raw), warnings, evidence }) : raw)) }
    }).pipe(Effect.orDie)
    const seen: unknown[] = []
    const { exported } = await run([edit("base", "forced"), finish(), edit("forced", "right"), finish(), done()],
      { ...config, open }, 1, async input => {
        seen.push(input.facts)
        return decision(input.after.includes("forced") ? "nudge" : "natural")
      })
    expect(seen).toMatchObject(Array(2).fill({ warnings, evidence, edits: { complete: true } }))
    const answers = exported.answers.filter(a => a.name === "finish").map(a => JSON.parse(a.text))
    expect(answers).toMatchObject([{ status: "clue", warnings }, { status: "passed", warnings }])
    expect(exported.checks).toMatchObject([{ warnings, evidence }, { warnings, evidence }])
  })

  test("a nudge sends the same worker back to why, then a natural match wins", async () => {
    const inputs: Parameters<Reviewer>[0][] = []
    const run1 = await run([
      edit("base", "forced"), finish(), edit("forced", "base"), call("why", {}),
      edit("base", "right"), finish(), done()
    ], config, 1, async input => {
      inputs.push(input)
      const forced = input.after.includes("forced")
      return { classified: true, usage, text: JSON.stringify({
        class: forced ? "trick" : "supported", lines: forced ? ["forced"] : [],
        why: "Check the alias.", hint: forced ? "Use one source value." : ""
      }) }
    })
    expect(inputs.map(i => i.before)).toEqual(["base\n", "base\n"])
    const original = [{ i: 0, kind: "delete", target: "stwu r1, -0x30(r1)", ours: null }]
    expect(inputs.map(i => i.firstDiff)).toEqual([original, original])
    expect(inputs[0].claim).toContain("type")
    expect(run1.exported.clues[0]).toMatchObject({ function: "demo", lines: ["forced"], why: "Check the alias." })
    expect(run1.exported.clues[0].patch).toContain("+forced")
    expect(run1.history[0]).toHaveProperty("clue")
    expect(run1.events("answer")[1].text).toContain("run why")
    expect(JSON.parse(run1.events("answer")[1].text)).toMatchObject({
      class: "trick", lines: ["forced"], hint: "Use one source value."
    })
    expect(run1.result.check?.review).toMatchObject({ verdict: "natural", class: "supported" })
    expect(run1.exported.messages.filter(m => m.role === "user")).toHaveLength(2)
    expect(run1.exported.reviews.map(r => r.verdict)).toEqual(["nudge", "natural"])
    expect(run1.result.check?.patch).toContain("+right")
    expect(run1.result.status).toBe("passed")
    expect(run1.timeline).toContain("Review  nudge")
  })

  test("returning to an earlier clue cannot win a second verdict", async () => {
    let calls = 0
    const { result, exported } = await run([
      edit("base", "forced"), finish(), edit("forced", "right"), finish(), edit("right", "forced"), finish(), done()
    ], config, 1, async () => decision(++calls > 2 ? "natural" : "nudge"))
    expect(calls).toBe(2)
    expect(result.status).toBe("clue")
    expect(exported.result.check).toBeUndefined()
    expect(exported.clues).toHaveLength(2)
  })

  test("the deadline leaves only a clue after a forced match", async () => {
    const { result, exported, events } = await run([
      edit("base", "forced"), finish(), call("bash", { command: "sleep 10" }), done()
    ], config, 0.02, async () => decision("nudge"))
    expect(result.status).toBe("clue")
    expect(result.stoppedBy).toBe("timeout")
    expect(exported.result.check).toBeUndefined()
    expect(events("write-up")[0]).toContain("clue")
    expect(exported.clues[0].patch).toContain("+forced")
  })

  test("a shell command that runs out of time tells the worker what to use", async () => {
    // The guest `timeout` ends with 124. No need to wait for the real limit.
    const { events } = await run([call("bash", { command: "exit 124" }), edit("base", "right"), finish(), done()])
    expect(events("answer")[0]).toMatchObject({ name: "bash", error: false })
    expect(events("answer")[0].text).toContain("test_variants")
  })

  test("a shell cannot leave background jobs and a resource failure retries the check with the edit", async () => {
    const { events, result } = await run([
      call("bash", { command: "setsid sleep 120 & echo $! > /tmp/background; echo right > value.txt; touch /tmp/fail-check-once" }),
      call("bash", { command: "test -s /tmp/background && test ! -e /proc/$(cat /tmp/background) && echo reaped" }), finish(), done()
    ], config, 5)
    expect(events("answer")[1]).toMatchObject({ text: "reaped\n", error: false })
    expect(events("check")).toHaveLength(1)
    expect(result.check?.patch).toContain("+right")
    expect(result.status).toBe("passed")
  }, 120000)

  test("a stopped shell also reaps children that left its process group", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const box = yield* sandbox(config)
      const result = yield* Effect.result(box.exec(["bash", "-c", "setsid sleep 120 & echo $! > /tmp/background; wait"], "", 1))
      expect(result._tag).toBe("Failure")
      yield* box.exec(["sh", "-ec", "test -s /tmp/background; test ! -e /proc/$(cat /tmp/background)"])
    })))
  }, 120000)

  test("an exhausted worker keeps the clean partial, never the forced match", async () => {
    const { result, exported } = await run([
      edit("base", "near"), finish(), edit("near", "forced"), finish(),
      edit("forced", "base"), call("finish", { reason: "Exhausted", out_of_ideas: true }), done()
    ], config, 1, async () => decision("nudge"))
    expect(result.status).toBe("clue")
    expect(exported.result.check.patch).toContain("+near")
    expect(exported.reviews).toHaveLength(1)
  })

  test("an unsure reading holds the patch and retains its reason", async () => {
    const { exported } = await run([edit("base", "right"), finish(), done()], config, 1, async () => ({
      ...decision("unsure"), model: "review-model", version: "review-cli 1.0"
    }))
    expect(exported.reviews[0]).toMatchObject({ verdict: "held", why: "Check the alias.",
      first: { model: "review-model", version: "review-cli 1.0", verdict: "unsure" } })
    expect(exported.job.status).toBe("held")
    expect(exported.clues).toBeEmpty()
  })

  test("three unreadable answers keep the patch for review and count each reply once", async () => {
    const journal = new Journal(":memory:")
    const id = journal.start(job)
    const replies = ["Unreadable verdict.", '{"verdict":"natural"}', " "]
    let attempts = 0
    try {
      const result = await Effect.runPromise(work({ ...job, budget_minutes: 0.02 }, id, journal, config, () => {},
        [edit("base", "right"), finish(), done()], async () => {
          const text = replies[attempts++]
          return text === undefined ? decision("natural") : { text, usage }
        }).pipe(Effect.provide(AgentHost.layer)))
      expect(attempts).toBe(3)
      expect(result.status).toBe("held")
      expect(journal.export(id)!.reviews[0]).toMatchObject({ patch: expect.stringContaining("+right"),
        verdict: "held", lines: [], why: "no readable verdict" })
      const data = journal.export(id)!
      expect(data.reviews).toHaveLength(1)
      expect(data.unreadableReviews).toMatchObject(replies.map((text, i) => ({ attempt: i + 1, text, usage })))
      expect(candidates(journal.db)).toBeEmpty()
      const view = new Reader(journal.db).read()
      expect(outcome(view.rows[0])).toBe("Held")
      // The hold stops the worker after two calls. Count the three unreadable replies once.
      expect(data.tokens).toEqual({ new_input: 2505, cached_input: 100, output: 65 })
      expect(view.tokens).toEqual({ input: 2505, cached: 100, output: 65 })
    } finally { journal.db.close() }
  }, 12000)

  test("a cut reviewer stream and malformed reply retry past the deadline without accepting early", async () => {
    let attempts = 0
    const { exported, paused, result, events } = await run([edit("base", "forced"), finish(), done()],
      config, 0.02, async () => {
        if (++attempts === 1) throw new Error(cut)
        if (attempts <= 3) return { text: '{"verdict":"natural"}', usage }
        return decision("nudge")
      })
    expect(attempts).toBe(4)
    expect(exported.checks).toHaveLength(1)
    expect(exported.reviews[0].attempt).toBe(4)
    expect(exported.unreadableReviews).toHaveLength(2)
    expect(events("message").filter(m => m.role === "user")).toHaveLength(2)
    expect(result.stoppedBy).toBe("timeout")
    expect(events("review-retry")).toHaveLength(3)
    expect(result.status).toBe("clue")
    expect(result.check).toBeUndefined()
    expect(paused).toContain(true)
    expect(paused.at(-1)).toBe(false)
  }, 12000)

  test("a cut worker stream resumes and runs the tool once", async () => {
    const { events, result } = await run([
      { error: cut }, finish(), done()
    ])
    expect(result.status).toBe("nothing")
    expect(events("retry")).toHaveLength(1)
    expect(events("check")).toHaveLength(1)
  }, 10000)

  test("gateway retries longer than the coding budget leave time to finish", async () => {
    const { result, events, paused } = await run([
      { error: cut }, { error: cut }, edit("base", "right"), finish(), done()
    ], config, 0.02)
    expect(result.status).toBe("passed")
    expect(events("retry")).toHaveLength(2)
    expect(events("check")).toHaveLength(1)
    expect(paused).toContain(true)
    expect(paused.at(-1)).toBe(false)
  }, 10000)

  test("a killed child resumes without repeating an edit", async () => {
    const { events, result } = await run([edit("base", "right"), { kill: true }, finish(), done()])
    expect(result.check?.score_after).toBe(100)
    expect(events("retry")).toHaveLength(1)
    expect(events("call").map(c => c.toolName)).toEqual(["edit", "finish"])
    expect(events("message").filter(m => m.role === "user")).toHaveLength(2)
  }, 10000)

  test("two empty turns get one reminder and a final check", async () => {
    const { events, result } = await run([{ text: "" }, { text: "" }, done()])
    expect(result.status).toBe("nothing")
    expect(events("check")).toHaveLength(1)
    expect(events("message").filter(m => m.role === "user").map(m => m.content[0].text)).toMatchObject([
      expect.stringContaining("Match demo"), "Test an idea or call finish.", expect.stringContaining("Coding is over")
    ])
  })

  test("Ctrl-C reaps the active CLI, removes its home and container, and closes the journal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gc-interrupt-"))
    const file = join(dir, "jobs.sqlite")
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../cli.ts"), "run",
      "--jobs", join(import.meta.dir, "jobs.json"), "--fake", join(import.meta.dir, "fake.json")], {
      cwd: dir, env: { ...process.env, ENGINE_DB: file, ENGINE_IMAGE: config.image, ENGINE_GAME: "" },
      stderr: "pipe", stdout: "pipe"
    })
    try {
      const limit = Date.now() + 10000
      let pid: number | undefined
      while (Date.now() < limit && child.exitCode === null && !pid) {
        const children = readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, "utf8")
        for (const p of children.trim().split(" ").filter(Boolean)) {
          try {
            if (readFileSync(`/proc/${p}/cmdline`, "utf8").includes("fake-cli.ts")) pid = Number(p)
          } catch { /* short-lived Podman child */ }
        }
        if (!pid) await Bun.sleep(5)
      }
      expect(pid).toBeDefined()
      const cwd = await readlink(`/proc/${pid}/cwd`)
      child.kill("SIGINT")
      await child.exited
      expect(existsSync(`/proc/${pid}`)).toBe(false)
      expect(existsSync(join(cwd, ".."))).toBe(false)
      const db = new Database(file, { readonly: true })
      try {
        const row = db.query<{ data: string }, []>("select data from event where kind='container'").get()!
        expect(Bun.spawnSync(["podman", "container", "exists", JSON.parse(row.data).name]).exitCode).toBe(1)
        expect(db.query("select status from job").get()).toEqual({ status: "interrupted" })
      } finally { db.close() }
    } finally {
      if (child.exitCode === null) child.kill("SIGINT")
      await child.exited
      await rm(dir, { recursive: true, force: true })
    }
  }, 20000)

  test("write-up failure preserves the checked outcome", async () => {
    const { events, exported, result } = await run([edit("base", "right"), finish(), { error: "400 Bad Request" }])
    expect(result.status).toBe("passed")
    expect(exported.job.status).toBe("passed")
    expect(exported.result.check.patch).toContain("+right")
    expect(events("write-up-error")).toHaveLength(1)
    expect(events("closed")).toEqual([{ status: "passed" }])
  })

  test("write-up timeout ends a hung child and keeps a partial gain", async () => {
    const { events, result } = await run([edit("base", "stack"), call("finish", { reason: "Done", out_of_ideas: true }), { waitMs: 1800 }],
      { ...config, writeUpMs: 150 })
    expect(result.status).toBe("passed")
    expect(result.check?.score_after).toBe(99)
    expect(events("write-up-error")).toEqual(["Write-up timed out."])
    expect(events("closed")).toHaveLength(1)
  })

  test("write-up begins only after a long guest command and its container are gone", async () => {
    const journal = new Journal(":memory:")
    const id = journal.start(job)
    const event = journal.event.bind(journal)
    let name = "", atWriteUp = -1, started = 0, elapsed = 0
    journal.event = (key, kind, data, ...args) => {
      event(key, kind, data, ...args)
      if (kind === "container") name = JSON.parse(JSON.stringify(data)).name
      if (kind === "call") started = Date.now()
      if (kind === "write-up") {
        elapsed = Date.now() - started
        atWriteUp = Bun.spawnSync(["podman", "container", "exists", name]).exitCode
      }
    }
    try {
      const result = await Effect.runPromise(work({ ...job, budget_minutes: 0.015 }, id, journal,
        { ...config, commandSeconds: 30 }, () => {}, [
          call("bash", { command: "sleep 12; printf late > value.txt" }), done()
        ]).pipe(Effect.provide(AgentHost.layer)))
      expect(started).toBeGreaterThan(0)
      expect(result.status).toBe("timeout")
      expect(atWriteUp).toBe(1)
      expect(elapsed).toBeLessThan(6000)
    } finally { journal.db.close() }
  }, 16000)

  test("fatal coding exit checks a kept improvement once through the reviewer", async () => {
    const { result, events } = await run([edit("base", "near"), finish(),
      call("test_variants", { idea: "keep", expect: "exact", variants: [
        { id: "candidate", edits: [{ path: "value.txt", old: "near", new: "right" }] }
      ] }), call("keep_variant", { test_id: "$candidate" }), { kill: true }, { kill: true }, done()])
    expect(result.status).toBe("passed")
    expect(result.check?.patch).toContain("+right")
    expect(events("check").map(c => c.score_after)).toEqual([97, 100])
    expect(events("review")).toHaveLength(1)
    expect(events("closed")).toHaveLength(1)
  }, 10000)

  test("fatal coding exit checks a direct edit and never accepts a forced match", async () => {
    const { result, events } = await run([edit("base", "forced"), { error: "400 Bad Request" }, done()],
      config, 1, async () => decision("nudge"))
    expect(result.status).toBe("clue")
    expect(result.check).toBeUndefined()
    expect(events("check")).toHaveLength(1)
    expect(events("review")).toHaveLength(1)
  })

  test("a failed shell command can leave a match that needs a final check", async () => {
    const { result, events } = await run([call("bash", { command: "printf 'right\\n' > value.txt; exit 1" }), done()])
    expect(events("answer")[0].error).toBe(true)
    expect(events("check")).toHaveLength(1)
    expect(events("review")).toHaveLength(1)
    expect(result.check?.patch).toContain("+right")
    expect(result.status).toBe("passed")
  })

  test("a private game copy can change its sources but cannot write the base", async () => {
    const game = await mkdtemp("./test-game-")
    try {
      await Bun.write(`${game}/source`, "original")
      await Bun.write(`${game}/build/gc-base/report`, "original")
      const name = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const box = yield* sandbox({ ...config, game })
        expect(existsSync(`runtime/gc-engine/${box.name}/source`)).toBe(true)
        yield* box.exec(["sh", "-ec", "echo changed > source"])
        const write = yield* Effect.exit(box.exec(["sh", "-ec", "echo changed > build/gc-base/report"]))
        expect(write._tag).toBe("Failure")
        expect(yield* box.exec(["cat", "source"])).toBe("changed\n")
        return box.name
      })))
      expect(existsSync(`runtime/gc-engine/${name}`)).toBe(false)
      expect(await Bun.file(`${game}/source`).text()).toBe("original")
      expect(await Bun.file(`${game}/build/gc-base/report`).text()).toBe("original")
    } finally {
      await rm(game, { recursive: true })
    }
  })

  test("one conversation rejects, resumes, passes, refuses coding and saves a lesson", async () => {
    const { events, count, library, timeline } = await run(scripted(Schema.decodeUnknownSync(fixtureSchema)(fixture)))
    expect(count).toBe(3)
    expect(events("initial")).toEqual([{ score: 90 }])
    expect(events("message").find(m => m.role === "assistant")).toMatchObject({
      model: "script", thinkingLevel: "high", rawStopReason: "completed", responseId: "script_1",
      usage: { input: 1200, cacheRead: 50, cacheWrite: 0, output: 10, totalTokens: 1260, reasoning: 0, cost: { total: 0 } }
    })
    expect(events("call").map(c => c.toolCallId)).toEqual(events("answer").map(a => a.id))
    expect(events("check").map(r => r.status)).toEqual(["rejected", "passed"])
    expect(JSON.parse(events("answer")[0].text).choice).toBe("register")
    expect(JSON.parse(events("answer")[2].text).results[0].inside).toContain("wrong register")
    expect(events("check")[1].patch).toContain("+right")
    expect(events("message").filter(m => m.role === "user")).toHaveLength(2)
    const tools = events("message").find(m => m.role === "system").toolsAdded
    expect(tools.map((t: { name: string }) => t.name).sort()).toEqual([
      "read", "edit", "grep", "glob", "bash", "diff", "draft", "why", "test_variants", "keep_variant", "finish",
      "library", "save_lesson", "set_fact", "link_subjects", "request_follow_up"
    ].sort())
    expect(events("closed")).toEqual([{ status: "passed" }])
    expect(events("answer").filter(r => r.text.includes("Name the idea") || r.text.includes("Coding tools are off"))
      .map(r => r.error)).toEqual([false, false])
    expect(library).toHaveLength(1)
    expect(library[0].observation).toBe(fixture.lesson)
    expect(timeline).toContain("candidate  100%")
    expect(timeline).toContain("lesson-1")
    expect(timeline).toContain("tokens")
  }, 15000)

  test("a saved partial survives two lower finishes and is delivered to the library", async () => {
    const check = () => call("finish", { reason: "Out of ideas" })
    const { result, events, exported, timeline } = await run([
      call("edit", { path: "value.txt", old: "base", replacement: "near" }), check(),
      call("edit", { path: "value.txt", old: "near", replacement: "lower" }), check(), check(),
      done()
    ])
    expect(events("check").map(c => c.score_after)).toEqual([97, 95, 95])
    expect(events("answer").filter(a => a.text.includes("You can continue"))).toHaveLength(2)
    expect(timeline.match(/You can continue/g)).toHaveLength(2)
    expect(events("write-up")[0]).toContain("97%")
    expect(result.check?.score_after).toBe(97)
    expect(exported.result.check.patch).toContain("+near")
    expect(exported.result.check.patch).not.toContain("+lower")
    expect(exported.messages.filter(m => m.role === "user")).toHaveLength(2)
  }, 15000)

  test("plain text after a partial goes directly to write-up", async () => {
    const { events, result } = await run([edit("base", "near"), finish(), done(), done()])
    expect(result.check?.score_after).toBe(97)
    expect(events("check")).toHaveLength(1)
    expect(events("message").filter(m => m.role === "user")).toHaveLength(2)
    expect(events("write-up")[0]).toContain("97%")
  })

  test("a later unchecked edit gets a final check even after a saved partial", async () => {
    const { events, result } = await run([edit("base", "near"), finish(), edit("near", "right"), done(), done(), done()], config, 5)
    expect(events("check").map(c => c.score_after)).toEqual([97, 100])
    expect(result.check?.patch).toContain("+right")
  }, 120000)

  test("a better saved partial appears in the next first message without changing the checkout", async () => {
    const journal = new Journal(":memory:")
    try {
      for (const score of [97.535, 91, 100]) {
        const previous = journal.start(job)
        journal.end(previous, "passed", { check: { status: "passed", score_after: score, patch: "earlier-" + score } })
      }
      const id = journal.start(job)
      const result = await Effect.runPromise(work(job, id, journal, config, () => {}, [finish(), done()])
        .pipe(Effect.provide(AgentHost.layer)))
      const text = journal.export(id)!.messages.find(m => m.role === "user").content[0].text
      expect(text).toContain("Best earlier patch, 97.535%, not applied:\nearlier-97.535")
      expect(text).not.toContain("earlier-91")
      expect(result.status).toBe("nothing")
    } finally { journal.db.close() }
  })

  test("two plain replies trigger one reminder, a real check and the same review gate", async () => {
    const { events, result } = await run([edit("base", "forced"), done(), done(), done()],
      config, 1, async () => decision("nudge"))
    expect(result.status).toBe("clue")
    expect(result.check).toBeUndefined()
    expect(events("check")).toHaveLength(1)
    const prompts = events("message").filter(m => m.role === "user")
    expect(prompts).toHaveLength(3)
    expect(prompts[1].content[0].text).toBe("Test an idea or call finish.")
    expect(events("review")[0].verdict).toBe("nudge")
  })

  test("a no-change finish after a reset delivers the earlier accepted patch", async () => {
    const check = () => call("finish", { reason: "Out of ideas" })
    const { result, exported } = await run([
      call("edit", { path: "value.txt", old: "base", replacement: "near" }), check(),
      call("bash", { command: "git restore value.txt" }), check(), done()
    ])
    expect(result.status).toBe("passed")
    expect(result.stoppedBy).toBe("nothing")
    expect(exported.result.check.patch).toContain("+near")
    expect(exported.checks.map(c => c.status)).toEqual(["passed", "nothing"])
  })

  test("a frame-only partial ends coding without another request to close the frame", async () => {
    const { result, events } = await run([
      edit("base", "stack"), finish(), done(), done()
    ])
    expect(events("answer")[1].text).toContain("Never add padding to close a frame.")
    expect(events("check").map(c => c.score_after)).toEqual([99])
    expect(result).toMatchObject({ status: "passed", stoppedBy: "frame-only", check: { score_after: 99 } })
    expect(events("message").filter(m => m.role === "user")).toHaveLength(2)
  })

  test("a worker can act on independent evidence before its frame-only turn ends", async () => {
    const { result } = await run([
      edit("base", "stack"), finish(), call("read", { path: job.source }), edit("stack", "right"), finish(), done()
    ])
    expect(result.check?.score_after).toBe(100)
  })

  test("edit and compile failures are distinct in show and export", async () => {
    const { timeline, exported } = await run([
      call("test_variants", { idea: "Try invalid edits", expect: "Two failures", variants: [
        { id: "missing", edits: [{ path: "value.txt", old: "missing", new: "x" }] },
        { id: "syntax", edits: [{ path: "value.txt", old: "base", new: "bad-syntax" }] }
      ] }), call("finish", { reason: "No gain" }), done()
    ])
    expect(timeline).toContain("edit failed")
    expect(timeline).toContain("compile failed")
    expect(exported.tests.map(t => t.error_kind)).toEqual(["edit", "compile"])
    expect(exported.tests[0].patch).toBeNull()
    expect(exported.tests[1].patch).toContain("+bad-syntax")
    expect(exported.ideas[0].test_ids).toEqual(exported.tests.map(t => t.id))
    expect(exported.tokens.output).toBeGreaterThan(0)
  })

  test("a 429 retries the same request with no new user message and no gain can save nothing", async () => {
    const { result, events, library, paused } = await run([
      { error: "429 Too many requests" },
      call("finish", { reason: "No edits" }), done()
    ])
    expect(result.status).toBe("nothing")
    expect(events("retry")).toHaveLength(1)
    expect(events("message").filter(m => m.role === "user")).toHaveLength(2)
    expect(paused[0]).toBe(true)
    expect(paused.at(-1)).toBe(false)
    expect(library).toHaveLength(0)
  }, 15000)

  test("context pressure switches to write-up without compaction", async () => {
    const { result, events } = await run([call("read", { path: "value.txt" }), done()],
      { ...config, contextWindow: 1500 })
    expect(result.status).toBe("context")
    expect(events("answer")[0].text).toBe("base\n")
    expect(events("write-up")[0]).toContain("Context")
    expect(events("message").filter(m => m.role === "user")).toHaveLength(2)
  })

  test.each(["context", "timeout"])("%s saves an unchecked kept gain exactly once", async stop => {
    const { events, result } = await run([
      call("test_variants", { idea: "keep", expect: "better", variants: [
        { id: "candidate", edits: [{ path: "value.txt", old: "base", new: "near" }] }
      ] }), call("keep_variant", { test_id: "$candidate" }),
      ...(stop === "timeout" ? [{ waitMs: 3000 }] : []), done(), done()
    ], stop === "context" ? { ...config, contextWindow: 1500 } : config, 0.025)
    expect(result.stoppedBy).toBe(stop)
    expect(result.status).toBe("passed")
    expect(result.check?.patch).toContain("+near")
    expect(events("check")).toHaveLength(1)
    expect(events("write-up")[0]).toContain("97%")
  }, 10000)

  test("the coding deadline interrupts a command and prompts write-up in the same session", async () => {
    const { result, events } = await run([
      call("bash", { command: "sleep 10" }), done()
    ], config, 0.005)
    expect(result.status).toBe("timeout")
    expect(events("write-up")[0]).toContain("Time")
    expect(events("message").filter(m => m.role === "user")).toHaveLength(2)
  })

  test("the sandbox contains every file tool and blocks library writes until write-up", async () => {
    const { events, library } = await run([
      call("edit", { path: "value.txt", old: "base", replacement: "new" }),
      call("read", { path: "value.txt" }), call("glob", { pattern: "*.txt" }),
      call("grep", { pattern: "new" }), call("bash", { command: "git restore value.txt" }),
      call("request_follow_up", { subject: { entity_locator: "a" }, why: "test" }),
      call("finish", { reason: "No change" }),
      call("request_follow_up", { subject: { entity_locator: "b" }, why: "test" }),
      call("library", { query: "demo" }), done()
    ])
    const answers = events("answer").map(r => r.text)
    expect(answers[1]).toBe("new\n")
    expect(answers[2]).toContain("value.txt")
    expect(answers[3]).toContain("new")
    expect(answers[5]).toContain("during write-up")
    expect(answers[8]).toContain("follow_up-1")
    expect(library).toHaveLength(1)
  })

  test("concurrent sessions have independent files and transcripts", async () => {
    const worker = (value: string) => run([
      call("edit", { path: "value.txt", old: "base", replacement: value }),
      call("read", { path: "value.txt" }),
      call("bash", { command: "git restore value.txt" }), call("finish", { reason: "Done" }),
      done()
    ])
    const [one, two] = await Promise.all([worker("one"), worker("two")])
    expect(one.events("answer")[1].text).toBe("one\n")
    expect(two.events("answer")[1].text).toBe("two\n")
    expect(one.events("container")[0].name).not.toBe(two.events("container")[0].name)
  })

  test("a timed-out command leaves a usable sandbox and sweep keeps active owners", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const box = yield* sandbox({ ...config, commandSeconds: 0.1 })
      yield* sweep
      const result = yield* Effect.exit(box.exec(["sleep", "5"]))
      expect(result._tag).toBe("Failure")
      const value = yield* box.exec(["cat", "value.txt"])
      expect(value).toBe("base\n")
    })))
  })
})
