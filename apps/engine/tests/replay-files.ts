// Replay a fixed sample of distinct, previously matched functions in the
// persistent queue. The evidence kit and model providers are not involved.
import { strict as assert } from "node:assert"
import { existsSync } from "node:fs"
import { Effect, Schema } from "effect"
import { call } from "../fake"
import { imports } from "../jobs"
import { key } from "../lead/report"
import { runContinuously } from "../lead/run"
import { prepare, writerLock } from "../lead/schema"
import { leadTools } from "../lead/server"
import { AgentHost } from "../mcp"
import { sharedGame } from "../measure"
import { Journal } from "../store"
import { work } from "../worker"

const [source, output, limit] = Bun.argv.slice(2)
const game = process.env.ENGINE_GAME
assert(game && source && output && !existsSync(output) && ["1", "2", "3"].includes(limit),
  "Supply ENGINE_GAME, a file of import records, a new journal and a per-file limit")
const jobs = Schema.decodeUnknownSync(imports)(await Bun.file(source).json())
const patches = new Map(jobs.map(j => [key(j), j.patch]))
assert(jobs.length <= 128 && patches.size === jobs.length)
const config = { image: process.env.ENGINE_IMAGE ?? "gc-worker", search: false, commandSeconds: 180,
  model: "script", thinking: "high" as const, contextWindow: 272000 }
const journal = new Journal(output)
const { db } = journal
const started = Date.now()
const run = Effect.gen(function* () {
  yield* writerLock(db)
  const shared = yield* sharedGame(journal, game, config.image)
  prepare(db, game)
  const tools = leadTools(db)
  const lead = (name: string, args: object) => Effect.promise(signal =>
    tools.find(t => t.name === name)!.execute(args, signal))
  yield* lead("set_workers", { workers: 20, per_file: Number(limit) })
  const queued = yield* lead("add_targets", { names: jobs.map(({ unit, symbol }) => ({ unit, symbol })) })
  assert.equal(JSON.parse(queued).added, jobs.length)
  const loop = runContinuously(db, game, undefined, (job, pause, place, waiting, places) => Effect.gen(function* () {
    const { id, snapshot } = yield* shared.dispatch({ ...job, place, places, waiting })
    const patch = Buffer.from(patches.get(key(job))!).toString("base64")
    // Failure to apply a historical edit is separate from a conflict at
    // integration. Never send conflict markers to the scripted reviewer.
    const command = `if echo '${patch}' | base64 -d | git apply --3way - 2>/dev/null; then
      echo applied
    else
      git restore --staged --worktree -- .
      echo missed
    fi`
    const result = yield* work(job, id, journal, { ...config, shared, ...snapshot }, pause, [
      call("bash", { command }), call("finish", { reason: "Replay a saved match." }), { text: "Done." }
    ])
    console.log(job.targetId, job.symbol, result.check?.integrated ?? result.status)
  }).pipe(Effect.scoped, Effect.orDie, Effect.asVoid), true)
  const done = Effect.gen(function* () {
    while (db.query("SELECT 1 FROM lead_target WHERE state IN ('active','waiting')").get()) yield* Effect.sleep(200)
  })
  yield* Effect.raceFirst(loop, done)
})
try {
  await Effect.runPromise(run.pipe(Effect.scoped, Effect.provide(AgentHost.layer)))
  // Count first submissions whose pinned source changed before admission.
  // A recheck of the same job does not add a second collision.
  const first = db.query<{ source: string; job: string; base: string; revision: string | null; reason: string | null }, []>(`
    SELECT j.source,e.job,s.data->>'$.commit' base,e.data->>'$.result.revision' revision,e.data->>'$.result.reason' reason
    FROM event e JOIN job j ON j.id=e.job JOIN event s ON s.job=e.job AND s.kind='start'
    WHERE e.kind='integration' ORDER BY e.rowid`).all()
  const seen = new Set<string>(), revisions = new Map<string, number>(), latest = new Map<string, number>()
  let stale = 0, collisions = 0
  for (const [i, row] of first.entries()) {
    if (!seen.has(row.job) && (latest.get(row.source) ?? -1) > (revisions.get(row.base) ?? -1)) {
      stale++
      if (row.reason) collisions++
    }
    seen.add(row.job)
    if (row.revision) {
      revisions.set(row.revision, i)
      latest.set(row.source, i)
    }
  }
  const refused = first.flatMap(row => row.reason ? [row.reason] : [])
  const missed = db.query("SELECT 1 FROM event WHERE kind='answer' AND data->>'$.name'='bash' AND trim(data->>'$.text',char(10))='missed'").all().length
  console.log({ perFile: Number(limit), jobs: jobs.length, files: new Set(jobs.map(j => j.source)).size, missed,
    submitted: seen.size, stale, collisions, refused, integrated: first.length - refused.length,
    seconds: (Date.now() - started) / 1000 })
} finally { journal.db.close() }
