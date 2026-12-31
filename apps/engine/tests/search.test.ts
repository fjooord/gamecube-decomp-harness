import { expect, test } from "bun:test"
import { Effect } from "effect"
import { search } from "../search"
import { SandboxError, type Sandbox } from "../sandbox"
import { Journal } from "../store"
import { prepare } from "../lead/schema"

const job = { unit: "unit", symbol: "demo", source: "src/unit.cpp" }

test("the lead sees failed checks and search never reuses an isolation failure", () => {
  const j = new Journal(":memory:")
  try {
    const id = j.start(job)
    j.event(id, "search", { unit: job.unit, file: "original", status: "refused", text: "not checked",
      reasons: ["unshare: Operation not permitted"] })
    prepare(j.db, "/game")
    expect(j.previousSearch(job, "original")).toBeNull()
    j.event(id, "search", { status: "error", reason: "Cannot run gc check" })
    j.event(id, "search", { status: "refused", reasons: ["own getter"] })
    prepare(j.db, "/game")
    expect(j.db.query("SELECT kind FROM lead_fault").all()).toEqual([{ kind: "search-error" }, { kind: "search-error" }])
  } finally { j.db.close() }
})

test("partial and refused results stay unapplied, and a file change invalidates a cached search", async () => {
  const journal = new Journal(":memory:")
  let calls = 0
  async function attempt(file: string, status: string, score: number | null) {
    const id = journal.start(job)
    const box: Sandbox = {
      name: "test",
      exec(args) {
        if (args[0] === "git") return Effect.succeed(file)
        expect(args).toEqual(["/opt/gc/search", "--function", job.symbol, "--unit", job.unit])
        calls++
        if (status === "error") return Effect.fail(new SandboxError({ message: "Not available" }))
        return Effect.succeed(JSON.stringify({ status, score, score_before: 90, text: "Tried getter",
          patch: score ? "+getter();" : null, edits: [{ path: job.source, old: "a", new: "b" }], helped: [] }))
      },
      gc: () => Effect.die("A partial patch must stay out of the checkout")
    }
    const hint = await Effect.runPromise(search(job, id, journal, () => box, crypto.randomUUID(),
      () => Effect.die("A partial patch must stay out of review")))
    journal.end(id, "nothing", {})
    return { hint, event: journal.export(id)!.searches[0] }
  }
  try {
    const first = await attempt("original", "matched", 99.595894)
    expect(first.hint).toContain("99.595894%")
    expect(first.hint).toContain("Do not test those single edits again.")
    expect(first.event.solved).toBe(false)
    const reused = await attempt("original", "nothing", null)
    expect(reused.event).toMatchObject({ status: "reused", ms: 0 })
    expect(reused.hint).toBe(first.hint)
    expect(calls).toBe(1)
    expect((await attempt("changed", "nearer", 95)).hint).toContain("95%")
    expect((await attempt("refused", "refused", 100)).hint).toContain("+getter();")
    expect((await attempt("empty", "nothing", null)).hint).toContain("Tried getter")
    expect((await attempt("retry", "error", null)).event.status).toBe("error")
    expect((await attempt("retry", "nearer", 96)).event.score).toBe(96)
    expect(calls).toBe(6)
    expect(journal.searchCount()).toBe(0)
  } finally { journal.db.close() }
})
