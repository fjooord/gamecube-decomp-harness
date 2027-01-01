import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AgentHost } from "../mcp"
import { call } from "../fake"
import { openRelated, relatedForGame } from "../related"
import { Journal } from "../store"
import { work } from "../worker"

const job = { unit: "mario/a", symbol: "read__Fv", source: "src/a.cpp" }
const revision = "b".repeat(40)
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "gc-test-related-"))
  const game = join(dir, "game")
  const people = join(game, "build/gc-base/people")
  mkdirSync(people, { recursive: true })
  writeFileSync(join(people, "revision"), revision + "\n")
  writeFileSync(join(people, "report.json"), "{}")
  const db = new Database(game + ".related.sqlite")
  db.run("CREATE TABLE meta(version,revision,report); CREATE TABLE related(unit,symbol,page,PRIMARY KEY(unit,symbol))")
  db.run("INSERT INTO meta VALUES(1,?,?)", [revision, new Bun.CryptoHasher("sha256").update("{}").digest("hex")])
  for (const unit of [job.unit, "mario/b"])
    db.run("INSERT INTO related VALUES(?,?,?)", [unit, job.symbol, JSON.stringify({
      target: { unit, symbol: job.symbol, file: job.source, matched: false }, callers: [], callees: [],
      sharedInlines: [], recorded: false, callerCount: 0, calleeCount: 0
    })])
  db.close()
  return { game, people, remove: () => rmSync(dir, { recursive: true }) }
}

test("a missing or stale index never supplies evidence", async () => {
  const f = fixture()
  try {
    expect(openRelated(f.game, join(f.game, "missing"))).toBeUndefined()
    writeFileSync(join(f.people, "report.json"), "changed")
    expect(() => openRelated(f.game)).toThrow("does not match")
    writeFileSync(join(f.people, "report.json"), "{}")
    writeFileSync(join(f.people, "revision"), "a".repeat(40))
    expect(await Effect.runPromise(Effect.scoped(relatedForGame(f.game)))).toBeUndefined()
  } finally { f.remove() }
})

test("worker calls both lookups via MCP, disambiguates units, and loses related in write-up", async () => {
  const f = fixture()
  const j = new Journal(":memory:")
  try {
    const id = j.start(job)
    j.save(id, "lesson", { observation: "prior compiler evidence", test_ids: [] })
    const open = () => Effect.succeed({ name: "fake",
      exec: () => Effect.succeed("gc check --parts parts_measured"),
      gc: (args: string[]) => Effect.succeed(JSON.stringify(args[0] === "diff"
        ? { unit: job.unit, function: job.symbol, source: job.source, score: 91, rows: [] }
        : { status: "nothing", score_before: 91, score_after: 91, patch: "", reasons: [], parts_measured: true, frame_parts: [] })) })
    const ask = (args: object) => call("related", args)
    const script = [ask({}), ask({ unit: "mario/b", symbol: job.symbol }), ask({ unit: job.unit }),
      ask({ unit: "' OR 1=1 --", symbol: job.symbol }), ask({ path: "/work" }), call("library", { query: "compiler" }),
      call("finish", { reason: "No further evidence.", out_of_ideas: true }), ask({}), { text: "Done" }]
    await Effect.runPromise(Effect.gen(function* () {
      const index = yield* relatedForGame(f.game)
      if (!index) throw new Error("Missing test index")
      yield* work(job, id, j, { open, related: index.lookup, image: "unused", commandSeconds: 10, model: "script",
        thinking: "high", contextWindow: 272000 }, () => {}, script)
    }).pipe(Effect.scoped, Effect.provide(AgentHost.layer)))
    const results = j.db.query<{ text: string }, []>("SELECT data->>'$.text' text FROM event WHERE kind='answer' ORDER BY rowid")
      .all().map(v => v.text)
    expect(JSON.parse(results[0])).toMatchObject({ revision, target: { unit: job.unit } })
    expect(JSON.parse(results[1]).target.unit).toBe("mario/b")
    expect(results[2]).toContain("both unit and symbol")
    expect(JSON.parse(results[3]).error).toContain("No such unit")
    expect(results[4]).toContain("required fields")
    expect(results[5]).toContain("prior compiler evidence")
    expect(results[7]).toContain("off during write-up")
  } finally { j.db.close(); f.remove() }
})
