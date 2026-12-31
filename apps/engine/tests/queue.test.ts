import { expect, test } from "bun:test"
import { Effect, Latch } from "effect"
import { queue } from "../queue"
import { Journal } from "../store"
import { system, workerPrompt } from "../prompt"

test("a freed slot takes the oldest unlocked file, but a gateway pause holds all new jobs", async () => {
  const start: string[] = []
  const jobs = ["a", "a", "b", "c", "d"].map((source, i) => ({ source, unit: source, symbol: String(i) }))
  const log: string[] = []
  const slots: [number, number][] = []
  const twoStarted = Latch.makeUnsafe()
  const fourStarted = Latch.makeUnsafe()
  await Effect.runPromise(queue(jobs, 2, (job, pause, place, waiting) => Effect.gen(function* () {
    slots.push([place, waiting])
    const id = job.symbol
    start.push(id)
    log.push("+" + id)
    if (id === "0") {
      yield* twoStarted.await
      pause(true)
      yield* Effect.yieldNow
      log.push("resume")
      pause(false)
      yield* fourStarted.await
    }
    if (id === "2") {
      twoStarted.openUnsafe()
      yield* Effect.yieldNow
    }
    if (id === "4") fourStarted.openUnsafe()
    log.push("-" + id)
  })))
  expect(start).toEqual(["0", "2", "3", "4", "1"])
  expect(slots.map(([, waiting]) => waiting)).toEqual([4, 3, 2, 1, 0])
  expect(slots.slice(0, 2).map(([place]) => place).sort()).toEqual([1, 2])
  expect(log.indexOf("+3")).toBeGreaterThan(log.indexOf("resume"))
  expect(log.indexOf("+3")).toBeLessThan(log.indexOf("-0"))
  expect(log.indexOf("+1")).toBeGreaterThan(log.indexOf("-0"))
})

test("tests belong to one run, cleared facts disappear from search and retain history", () => {
  const journal = new Journal(":memory:")
  const job = { symbol: "demo", unit: "demo", source: "demo.cpp" }
  const a = journal.start(job)
  const b = journal.start(job)
  const t = journal.test(a, "guess", "change", "diff", { id: "1", score: null, error: "compile", ms: 2 })
  expect(journal.patch(b, t)).toBeUndefined()
  expect(journal.save(b, "lesson", { test_ids: [t] }).status).toBe("refused")
  const fact = { subject: { target_stable_key: "demo" }, type: "purpose" }
  journal.save(a, "fact", { ...fact, value: "test", op: "write" })
  expect(journal.library("test")).toHaveLength(1)
  expect(journal.library("test")[0].origin).toBe("made in this run")
  journal.save(b, "fact", { ...fact, value: "", op: "clear" })
  expect(journal.library("test")).toHaveLength(0)
  expect(journal.db.query("select * from fact").all()).toHaveLength(2)
  expect(journal.history(job)).toHaveLength(1)
  journal.end(a, "nothing", {})
  journal.recover(() => false)
  expect(journal.show(a)).toContain("Closed  nothing")
  expect(journal.show(b)).toContain("Closed  interrupted")
  journal.db.close()
})

test("system prompt stays under the word limit", () => {
  expect(system.split(/\s+/).length).toBeLessThan(600)
  expect(system).not.toContain("test_accessor")
  const full = workerPrompt({ accessor: true, tries: true })
  expect(full.split(/\s+/).length).toBeLessThan(600)
  expect(full).toContain("test_accessor (/opt/gc/accessor)")
})

test("recovery retains accepted work, token counts and distinct old diagnostics", () => {
  const journal = new Journal(":memory:")
  const id = journal.start({ symbol: "demo", unit: "demo", source: "demo.cpp" })
  journal.accept(id, { score_after: 97, patch: "accepted" })
  journal.event(id, "message", { role: "assistant", content: [], usage: {
    input: 42, cacheRead: 1234, cacheWrite: 8, output: 17
  } })
  for (const error of ["patch does not apply", "syntax error"]) {
    journal.test(id, "idea", "expected", "", { id: error, score: null, ms: 0, error })
  }
  journal.test(id, "idea", "expected", null, { id: "tool", score: null, ms: 0, error: "io", error_kind: null })
  journal.recover(() => false)
  const data = journal.export(id)!
  expect(data.result.check.patch).toBe("accepted")
  expect(data.job.status).toBe("interrupted")
  expect(data.tests.map(t => t.error_kind)).toEqual(["edit", "compile", null])
  expect(journal.show(id)).toContain("gc failed")
  expect(data.tokens).toEqual({ new_input: 50, cached_input: 1234, output: 17 })
  expect(journal.status()[0]).toMatchObject(data.tokens)
  expect(journal.show(id)).toContain("50 new input, 1234 cached input, 17 output tokens")
  journal.db.close()
})
