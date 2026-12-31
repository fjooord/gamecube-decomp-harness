// Linux integration proof. Supply a *copy* of the first run and a fresh output
// path. Uses real Podman, MWCC and the scripted CLI. No provider requests.
import { strict as assert } from "node:assert"
import { existsSync } from "node:fs"
import { Effect } from "effect"
import { call } from "../fake"
import { AgentHost } from "../mcp"
import { candidates, sharedGame, writerLock } from "../measure"
import { readBuilds } from "../measure/history"
import { queue } from "../queue"
import { Journal } from "../store"
import { work } from "../worker"

const [source, output] = Bun.argv.slice(2)
const game = process.env.ENGINE_GAME
assert(source && output && game && !existsSync(output), "Supply ENGINE_GAME, recording.db and a new output path")
const image = process.env.ENGINE_IMAGE ?? "gc-worker"
const before = new Journal(source, true)
const jobs = candidates(before.db).map(({ job, patch, symbol, unit }) => ({
  source: before.export(job)!.job.source, symbol, unit, patch
}))
before.db.close()
assert.equal(jobs.length, 47)
for (let i = jobs.length - 1; i; i--) {
  const j = Math.floor(Math.random() * (i + 1))
  ;[jobs[i], jobs[j]] = [jobs[j], jobs[i]]
}
const journal = new Journal(output)
const started = Date.now()
const config = { image, commandSeconds: 180, model: "script", thinking: "high" as const, contextWindow: 272000 }
const run = Effect.gen(function* () {
  yield* writerLock(journal.db)
  const shared = yield* sharedGame(journal, game, image)
  let count = 0
  yield* queue(jobs, 20, ({ patch, ...job }, pause, place, waiting) => Effect.gen(function* () {
    const { game, commit } = yield* shared.checkout
    const id = journal.start({ ...job, place, places: 20, waiting, commit })
    shared.started()
    const script = [
      { waitMs: Math.floor(Math.random() * 1000) },
      call("bash", { command: "git apply --3way - <<'PATCH'\n" + patch + "\nPATCH\n" }),
      call("finish", { reason: "Replay a recorded match." }), { text: "Done." }
    ]
    const result = yield* work(job, id, journal, { ...config, shared, game, commit }, pause, script).pipe(Effect.exit)
    console.log(++count, Math.round((Date.now() - started) / 1000), id, job.symbol,
      result._tag === "Success" ? result.value.check?.integrated ?? result.value.status : "failed")
  }).pipe(Effect.scoped))
  return shared.latest()
})
try {
  const head = await Effect.runPromise(run.pipe(Effect.scoped, Effect.provide(AgentHost.layer)))
  const history = readBuilds(journal.db, 0)
  const latest = history.builds.at(-1)!.result
  console.log({ head, builds: history.builds.length, latest, seconds: (Date.now() - started) / 1000 })
  assert.equal(candidates(journal.db).length, 47)
  assert.equal(history.builds.length, 48)
  assert("report" in latest && latest.exact === 10754 && latest.total === 12881 && latest.revision === head)
} finally { journal.db.close() }
