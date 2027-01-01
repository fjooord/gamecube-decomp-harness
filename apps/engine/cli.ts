#!/usr/bin/env bun
import { held, heldCount, isHeld, settle } from "./held"
import { parseArgs } from "node:util"
import { resolve } from "node:path"
import { BunRuntime } from "@effect/platform-bun"
import { Cause, Config, ConfigProvider, Effect, Exit, Fiber, Latch, Schema } from "effect"
import { daytonaRun, type DaytonaV2 } from "./daytona"
import type { VersionBundle } from "./game-version"
import { fixture, scripted } from "./fake"
import { importJobs, jobs, readJson, selectJobs, writeJson } from "./jobs"
import { AgentHost } from "./mcp"
import { contextFor, efforts, parseLanes } from "./model"
import { verify } from "./measure/verify"
import { prepareSwitch } from "./measure/switch"
import { sharedGame } from "./measure"
import { prepare, writerLock } from "./lead/schema"
import { enqueueImports, runContinuously, type Pending } from "./lead/run"
import { serveLead } from "./lead/server"
import { queue } from "./queue"
import { relatedForGame } from "./related"
import { defaultReviewer } from "./review"
import { sweep } from "./sandbox"
import { formatTokens, Store } from "./store"
import { callbacks } from "./tools"
import { work, WorkerError } from "./worker"

// New databases and exports contain the full transcript and the candidate patch.
process.umask(0o077)

const program = (client?: DaytonaV2) => Effect.gen(function* () {
  const { values, positionals } = yield* Effect.try(() => parseArgs({
    args: Bun.argv.slice(2), allowPositionals: true, options: {
      snapshot: { type: "boolean" }, db: { type: "string" }, port: { type: "string" }, host: { type: "string" },
      jobs: { type: "string" }, workers: { type: "string" }, fake: { type: "string" },
      verdicts: { type: "string" }, prepared: { type: "string" },
      "requeue-nudges": { type: "boolean" },
      from: { type: "string" }, count: { type: "string" }, out: { type: "string" },
      min: { type: "string", default: "0" }, max: { type: "string", default: "100" }
    }
  }))
  const [command, id] = positionals
  if (values["requeue-nudges"] && (command !== "run" || values.jobs))
    return yield* new WorkerError({ message: "Use run --requeue-nudges on a persistent journal." })
  const game = yield* Config.String("ENGINE_GAME").pipe(Config.withDefault(resolve("game")))
  if (command === "jobs") {
    const count = Number(values.count), min = Number(values.min), max = Number(values.max)
    if (!values.from || !Number.isSafeInteger(count) || count < 1 || !(0 <= min && min <= max && max <= 100))
      return yield* new WorkerError({ message: "engine jobs --from FILE --count N [--min 0 --max 100 --out jobs.json]" })
    const selected = yield* selectJobs(values.from, game, count, min, max)
    const out = values.out ?? "jobs.json"
    if (!selected.length) return yield* new WorkerError({ message: "No matching functions with source files." })
    yield* writeJson(out, selected)
    return console.log(`${selected.length} jobs written to ${out}`)
  }
  const path = yield* Config.String("ENGINE_DB").pipe(Config.withDefault(values.fake ? "fake.sqlite" : "engine.sqlite"))
  if (command === "lead") return yield* serveLead(values.db ?? path)
  if (command === "view") {
    const { serveViewer } = yield* Effect.tryPromise(() => import("./view/server"))
    return yield* serveViewer(values.db ?? path, Number(values.port ?? 4174), values.host, values.snapshot)
  }
  const run = Effect.gen(function* () {
    const journal = yield* Store
    if (command === "prepare-switch") {
      if (!values.db || !values.out || !values.verdicts || resolve(values.out) === resolve(values.db))
        return yield* new WorkerError({ message: "engine prepare-switch --db BACKUP --verdicts FILE --out FILE" })
      const image = yield* Config.String("ENGINE_IMAGE").pipe(Config.withDefault("gc-worker"))
      return yield* prepareSwitch(journal, game, image, values.verdicts, values.out, values.prepared)
    }
    if ((values.verdicts || values.prepared) && (!values.verdicts || command !== "run" || values.jobs))
      return yield* new WorkerError({ message: "Use run --verdicts FILE [--prepared FILE] on a persistent journal." })
    if (command === "verify") {
      const image = yield* Config.String("ENGINE_IMAGE").pipe(Config.withDefault("gc-worker"))
      return yield* verify(journal.db, game, image, true)
    }
    if (command === "held") return console.log(JSON.stringify(held(journal.db, 0, -1)))
    if (command === "settle" && id) {
      const result = yield* Effect.try(() => settle(journal.db, id, positionals[2], positionals.slice(3).join(" ")))
      return console.log(JSON.stringify(result))
    }
    if (command === "status") {
      console.log("Held:", heldCount(journal.db))
      console.table(journal.status())
      return console.log(`Functions solved by search: ${journal.searchCount()}`)
    }
    if (command === "export" && id) {
      const data = journal.export(id)
      if (!data) return yield* new WorkerError({ message: "Unknown job." })
      const out = values.out ?? `${id}.json`
      yield* writeJson(out, data)
      return console.log(out)
    }
    if (command === "show" && id) {
      const text = journal.show(id)
      if (!text) return yield* new WorkerError({ message: "Unknown job." })
      return console.log(text)
    }
    if (command === "index") {
      yield* writerLock(journal.db)
      return yield* Effect.try(() => prepare(journal.db, resolve(game)))
    }
    const workers = Number(values.workers ?? 1)
    const file = command === "import" ? values.from : values.jobs
    if ((command !== "run" && command !== "import") || (command === "import" && !file) ||
        !Number.isSafeInteger(workers) || workers < (file ? 1 : 0) || workers > 128 || positionals.length !== 1)
      return yield* new WorkerError({ message: "engine run [--jobs FILE] | import --from FILE [--workers N] | lead --db FILE | jobs | show ID | export ID | status" })
    const pending: readonly Pending[] | undefined = !file ? undefined : command === "import"
      ? yield* importJobs(file, game)
      : yield* Schema.decodeUnknownEffect(jobs)(yield* readJson(file))
    const fake = values.fake !== undefined ? yield* Schema.decodeUnknownEffect(fixture)(yield* readJson(values.fake)) : undefined
    if (command === "import" && pending) {
      const online = yield* Effect.try(() => enqueueImports(journal.db, pending, !!fake))
      if (online) return console.log(`Queued ${online.added} imports on the running engine. Skipped ${pending.length - online.added} duplicates.`)
    }
    if (!game && (!fake || !pending || command === "import"))
      return yield* new WorkerError({ message: "A prepared game is required for live work and imports." })
    const model = yield* Config.String("ENGINE_MODEL").pipe(Config.withDefault("claude-opus-5-6"))
    const laneConfig = yield* Config.String("ENGINE_LANES").pipe(Config.withDefault(""))
    const lanes = laneConfig.trim() ? yield* Effect.try(() => parseLanes(laneConfig)) : undefined
    const retries: Pending[] = []
    const related = game && command === "run" ? yield* relatedForGame(game) : undefined
    const config = {
      ...(related && { related: related.lookup }),
      ...(pending && { batchRetry: (job: Pending) => retries.push(job) }),
      factsTool: yield* Config.String("ENGINE_REVIEW_FACTS").pipe(Config.withDefault("./facts-tool")),
      search: yield* Config.Boolean("ENGINE_SEARCH").pipe(Config.withDefault(true)),
      image: yield* Config.String("ENGINE_IMAGE").pipe(Config.withDefault("gc-worker")),
      commandSeconds: 120,
      model,
      reviewerModel: yield* Config.String("ENGINE_REVIEWER_MODEL").pipe(Config.withDefault(defaultReviewer)),
      thinking: yield* Config.schema(Schema.Literals(efforts), "ENGINE_THINKING").pipe(Config.withDefault("high")),
      contextWindow: yield* Config.Int("ENGINE_CONTEXT").pipe(Config.withDefault(contextFor(model))),
      ...(lanes && { lanes })
    }
    yield* writerLock(journal.db)
    const backend = yield* Config.String("ENGINE_SANDBOX").pipe(Config.withDefault((fake || command === "import") && !client ? "podman" : "daytona"))
    if (backend !== "podman" && backend !== "daytona")
      return yield* new WorkerError({ message: "Set ENGINE_SANDBOX to daytona or podman." })
    if (backend === "daytona" && !client)
      return yield* new WorkerError({ message: "Use bun apps/engine/launch.ts run for Daytona." })
    yield* sweep
    const cloud = backend === "daytona" ? yield* daytonaRun(client!, yield* Effect.try(() => {
      // The writer lock makes an interrupted run safe to recover by label.
      journal.db.run("CREATE TABLE IF NOT EXISTS sandbox_run (id INTEGER PRIMARY KEY, run TEXT NOT NULL)")
      journal.db.run("INSERT OR IGNORE INTO sandbox_run VALUES (1,?)", [crypto.randomUUID()])
      return journal.db.query<{run: string}, []>("SELECT run FROM sandbox_run WHERE id=1").get()!.run
    }), yield* Config.Int("ENGINE_SANDBOX_SECONDS").pipe(Config.withDefault(2400))) : undefined
    journal.recover(() => false)
    const shared = game ? yield* sharedGame(journal, game, config.image, command === "run" ? values.from : undefined,
      values.verdicts, values.prepared) : undefined
    const finished = yield* Latch.make()
    const verifier = yield* Effect.forkScoped(Effect.gen(function* () {
      if (!shared) return
      for (;;) {
        const done = yield* Effect.raceFirst(finished.await.pipe(Effect.as(true)), Effect.sleep("30 seconds").pipe(Effect.as(false)))
        if (shared.verificationDue()) yield* verify(journal.db, game, config.image, false).pipe(
          Effect.catchCause(cause => Effect.sync(() => console.error("Clean verification failed", Cause.pretty(cause)))))
        if (done) return
      }
    }))
    const start = Date.now()
    const counts = { held: 0, matched: 0, "shared repair": 0, "code right": 0, "code gain": 0, "taken out by the audit": 0, unsure: 0, rejected: 0, clue: 0, better: 0, nothing: 0, failed: 0, interrupted: 0 }
    const total = { new_input: 0, cached_input: 0, output: 0 }
    const dispatch = (job: Pending, unavailable: (down: boolean) => void, place: number, waiting: number,
      places = Math.min(workers, pending?.length ?? 0)) => Effect.gen(function* () {
      if (pending && isHeld(journal.db, job)) return
      const { imported, ...target } = job
      const start = { ...target, place, waiting, places,
        ...(imported && { origin: "import", from: imported.from, note: imported.note }) }
      const { id, snapshot } = shared ? yield* shared.dispatch(start) : { id: journal.start(start), snapshot: undefined }
      const began = Date.now()
      const open = cloud && ((path: string, bundle?: VersionBundle) =>
        cloud(path, detail => journal.event(id, "sandbox-wait", detail), bundle))
      yield* work(target, id, journal, { ...config, ...(imported && { imported }), ...snapshot, ...(open && { open }), ...(shared && { shared }) },
        unavailable, fake && scripted(fake)).pipe(
        Effect.onExit(exit => Effect.sync(() => {
          const t = journal.usage(id)
          total.new_input += t.new_input
          total.cached_input += t.cached_input
          total.output += t.output
          const check = Exit.isSuccess(exit) ? exit.value.check : undefined
          const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
          const outcome = interrupted ? "interrupted" : Exit.isFailure(exit) ? "failed" : exit.value.status === "held" ? "held" : exit.value.status === "clue" ? "clue"
            : exit.value.status === "rejected" ? "rejected" : check?.status !== "passed" ? "nothing"
            : check.takeout ? "taken out by the audit"
            : check.code_gain ? check.integrated ? "code gain" : "unsure"
            : check.code_right ? check.integrated ? "code right" : "unsure"
            : check.repair ? check.integrated ? "shared repair" : "unsure"
            : check.score_after === 100 ? check.integrated || !shared ? "matched" : "unsure" : "better"
          counts[outcome]++
          const detail = interrupted ? "" : Exit.isFailure(exit) ? Cause.pretty(exit.cause).split("\n")[0] :
            check ? `${check.score_before}% → ${check.score_after}%` : exit.value.stoppedBy
          if ((imported?.code_right || imported?.code_gain || imported?.takeout) && check?.status === "rejected") console.log(id, check.reasons.join(" "))
          console.log(`${id} ${job.symbol} ${outcome} ${detail} ${((Date.now() - began) / 1000).toFixed(1)}s ${formatTokens(t)}`)
        })),
        Effect.catchCause(() => Effect.void)
      )
    }).pipe(Effect.scoped)
    const task = pending ? queue(pending, workers, dispatch).pipe(
      Effect.andThen(() => queue(retries, workers, dispatch)))
      : runContinuously(journal.db, resolve(game), values.workers === undefined ? undefined : workers, dispatch, !!fake,
          values["requeue-nudges"], config)
    yield* task.pipe(Effect.provide(AgentHost.layer), Effect.ensuring(Effect.sync(() => {
      const minutes = ((Date.now() - start) / 60000).toFixed(2)
      console.log(`Matched ${counts.matched}, held ${counts.held}, shared repairs ${counts["shared repair"]}, code right ${counts["code right"]}, code gains ${counts["code gain"]}, unsure ${counts.unsure}, rejected ${counts.rejected}, clues ${counts.clue}, better ${counts.better}, nothing ${counts.nothing}, failed ${counts.failed}, interrupted ${counts.interrupted}, ${minutes} minutes, ${formatTokens(total)}`)
    })))
    finished.openUnsafe()
    yield* Fiber.join(verifier)
    if (shared?.blocked()) return yield* new WorkerError({ message: "Integration stopped. Inspect the clean verification history." })
    if (counts.failed) return yield* new WorkerError({ message: `${counts.failed} failed jobs.` })
  })
  yield* run.pipe(Effect.scoped, Effect.provide(Store.layer(values.db ?? path, !["run", "index", "import", "settle"].includes(command))))
})

export const main = (client?: { v2: DaytonaV2, close(): Promise<void> }) => program(client?.v2).pipe(
  Effect.ensuring(Effect.promise(async () => { await client?.close() })),
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ preserveEmptyStrings: true }))),
  Effect.ensuring(Effect.promise(() => callbacks.dispose())),
  BunRuntime.runMain
)

if (import.meta.main) main()
