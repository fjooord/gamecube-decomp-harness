import { describe, expect, test } from "bun:test"
import { fauxAssistantMessage, type FauxResponseStep } from "#pi/model"
import { Effect } from "effect"
import { call, scripted } from "../fake"
import { Journal } from "../store"
import { sandbox, sweep } from "../sandbox"
import { work } from "../worker"
import fixture from "./fake.json"

const config = { image: "gc-engine-test", commandSeconds: 5, model: "script", thinking: "high" as const, contextWindow: 272000 }
const job = { symbol: "demo", source: "value.txt" }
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
  const library = journal.library(job.symbol)
  journal.db.close()
  expect(Bun.spawnSync(["podman", "container", "exists", events("container")[0].name]).exitCode).toBe(1)
  return { result, paused, events, timeline, count, library }
}

describe.skipIf(!ready)("Pi with a real Podman sandbox", () => {
  test("one conversation rejects, resumes, passes, refuses coding and saves a lesson", async () => {
    const { events, count, library, timeline } = await run(scripted(fixture))
    expect(count).toBe(3)
    expect(events("check").map(r => r.status)).toEqual(["rejected", "passed"])
    expect(events("check")[1].patch).toContain("+right")
    expect(events("message").filter(m => m.role === "user")).toHaveLength(2)
    const tools = events("message").find(m => m.role === "system").toolsAdded
    expect(tools.map((t: { name: string }) => t.name).sort()).toEqual([
      "read", "edit", "grep", "glob", "bash", "diff", "test_variants", "keep_variant", "finish",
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
