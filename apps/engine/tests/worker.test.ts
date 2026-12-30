import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { fauxAssistantMessage, type FauxResponseStep } from "#pi/model"
import { Effect, Schema } from "effect"
import { call, scripted, fixture as fixtureSchema } from "../fake"
import { Journal } from "../store"
import { sandbox, sweep } from "../sandbox"
import { work } from "../worker"
import fixture from "./fake.json"

const config = { image: "gc-engine-test", commandSeconds: 5, model: "script", thinking: "high" as const, contextWindow: 272000 }
const job = { symbol: "demo", unit: "demo", source: "value.txt" }
const ready = Bun.which("podman") && Bun.spawnSync(["podman", "image", "exists", config.image]).success

async function run(script: FauxResponseStep[], options = config, budget_minutes = 1) {
  const journal = new Journal(":memory:")
  const id = journal.start(job)
  const paused: boolean[] = []
  const result = await Effect.runPromise(work({ ...job, budget_minutes }, id, journal, options, b => paused.push(b), script))
  const rows = journal.db.query<{ kind: string; data: string }, []>("select * from event order by rowid").all()
  const events = (kind: string) => rows.filter(r => r.kind === kind).map(r => JSON.parse(r.data))
  const timeline = journal.show(id)!
  const count = journal.history(job).length
  const exported = journal.export(id)!
  const library = journal.library(job.symbol)
  journal.db.close()
  expect(Bun.spawnSync(["podman", "container", "exists", events("container")[0].name]).exitCode).toBe(1)
  return { result, paused, events, timeline, count, library, exported }
}

describe.skipIf(!ready)("Pi with a real Podman sandbox", () => {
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
      fauxAssistantMessage("Done")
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

  test("a no-change finish after a reset delivers the earlier accepted patch", async () => {
    const check = () => call("finish", { reason: "Out of ideas" })
    const { result, exported } = await run([
      call("edit", { path: "value.txt", old: "base", replacement: "near" }), check(),
      call("bash", { command: "git restore value.txt" }), check(), fauxAssistantMessage("Done")
    ])
    expect(result.status).toBe("passed")
    expect(result.stoppedBy).toBe("nothing")
    expect(exported.result.check.patch).toContain("+near")
    expect(exported.checks.map(c => c.status)).toEqual(["passed", "nothing"])
  })

  test("a stack-only remainder ends coding immediately", async () => {
    const { result } = await run([
      call("edit", { path: "value.txt", old: "base", replacement: "stack" }),
      call("finish", { reason: "Stack only" }), fauxAssistantMessage("Done")
    ])
    expect(result.check?.score_after).toBe(99)
  })

  test("edit and compile failures are distinct in show and export", async () => {
    const { timeline, exported } = await run([
      call("test_variants", { idea: "Try invalid edits", expect: "Two failures", variants: [
        { id: "missing", edits: [{ path: "value.txt", old: "missing", new: "x" }] },
        { id: "syntax", edits: [{ path: "value.txt", old: "base", new: "bad-syntax" }] }
      ] }), call("finish", { reason: "No gain" }), fauxAssistantMessage("Done")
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
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too many requests" }),
      call("finish", { reason: "No edits" }), fauxAssistantMessage("Done")
    ])
    expect(result.status).toBe("nothing")
    expect(events("retry")).toHaveLength(1)
    expect(events("message").filter(m => m.role === "user")).toHaveLength(2)
    expect(paused[0]).toBe(true)
    expect(paused.at(-1)).toBe(false)
    expect(library).toHaveLength(0)
  }, 15000)

  test("context pressure switches to write-up without compaction", async () => {
    const { result, events } = await run([call("read", { path: "value.txt" }), fauxAssistantMessage("Done")],
      { ...config, contextWindow: 1500 })
    expect(result.status).toBe("context")
    expect(events("answer")[0].text).toBe("base\n")
    expect(events("write-up")[0]).toContain("Context")
    expect(events("message").filter(m => m.role === "user")).toHaveLength(2)
  })

  test("the coding deadline interrupts a command and prompts write-up in the same session", async () => {
    const { result, events } = await run([
      call("bash", { command: "sleep 10" }), fauxAssistantMessage("Done")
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
      call("library", { query: "demo" }), fauxAssistantMessage("Done")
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
      fauxAssistantMessage("Done")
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
