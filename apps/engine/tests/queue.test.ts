import { expect, test } from "bun:test"
import { Effect, Latch } from "effect"
import { queue } from "../queue"
import { Journal } from "../store"
import { system } from "../prompt"

test("a freed slot takes the oldest unlocked file, but a gateway pause holds all new jobs", async () => {
  const start: string[] = []
  const jobs = ["a", "a", "b", "c", "d"].map((source, i) => ({ source, symbol: String(i) }))
  const log: string[] = []
  const twoStarted = Latch.makeUnsafe()
  const fourStarted = Latch.makeUnsafe()
  await Effect.runPromise(queue(jobs, 2, (job, pause) => Effect.gen(function* () {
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
  expect(log.indexOf("+3")).toBeGreaterThan(log.indexOf("resume"))
  expect(log.indexOf("+3")).toBeLessThan(log.indexOf("-0"))
  expect(log.indexOf("+1")).toBeGreaterThan(log.indexOf("-0"))
})

test("tests belong to one run, cleared facts disappear from search and retain history", () => {
  const journal = new Journal(":memory:")
  const job = { symbol: "demo", source: "demo.cpp" }
  const a = journal.start(job)
  const b = journal.start(job)
  const t = journal.test(a, "guess", "change", "diff", { id: "1", score: null, error: "compile", ms: 2 })
  expect(journal.patch(b, t)).toBeUndefined()
  expect(journal.save(b, "lesson", { test_ids: [t] }).status).toBe("refused")
  const fact = { subject: { target_stable_key: "demo" }, type: "purpose" }
  journal.save(a, "fact", { ...fact, value: "test", op: "write" })
  expect(journal.library("test")).toHaveLength(1)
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
})
