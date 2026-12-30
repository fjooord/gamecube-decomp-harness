#!/usr/bin/env bun
import { parseArgs } from "node:util"
import { homedir } from "node:os"
import { BunRuntime } from "@effect/platform-bun"
import { Cause, Config, ConfigProvider, Effect, Schema } from "effect"
import { fixture, scripted } from "./fake"
import { queue } from "./queue"
import { sweep } from "./sandbox"
import { Store } from "./store"
import { callbacks } from "./tools"
import { work, WorkerError } from "./worker"

const jobs = Schema.NonEmptyArray(Schema.Struct({
  source: Schema.String.check(Schema.isPattern(/^(?!\/)(?!.*(?:^|\/)\.{1,2}\/)(?!.*\/\/).+\S$/)),
  symbol: Schema.NonEmptyString,
  budget_minutes: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0)))
}))

const program = Effect.gen(function* () {
  const { values, positionals } = yield* Effect.try(() => parseArgs({
    args: Bun.argv.slice(2), allowPositionals: true, options: {
      jobs: { type: "string" }, workers: { type: "string", default: "1" }, fake: { type: "string" }
    }
  }))
  const [command, id] = positionals
  const path = yield* Config.String("ENGINE_DB").pipe(Config.withDefault(values.fake ? "fake.sqlite" : "engine.sqlite"))
  const run = Effect.gen(function* () {
    const journal = yield* Store
    if (command === "status") return console.table(journal.status())
    if (command === "show" && id) {
      const text = journal.show(id)
      if (!text) return yield* new WorkerError({ message: "Unknown job." })
      return console.log(text)
    }
    const workers = Number(values.workers)
    if (command !== "run" || !values.jobs || !Number.isSafeInteger(workers) || workers < 1 || positionals.length !== 1)
      return yield* new WorkerError({ message: "engine run --jobs FILE --workers N [--fake FILE] | show ID | status" })

    const file = (path: string) => Effect.tryPromise(() => Bun.file(path).json())
    const pending = yield* Schema.decodeUnknownEffect(jobs)(yield* file(values.jobs))
    const fake = values.fake !== undefined ? yield* Schema.decodeUnknownEffect(fixture)(yield* file(values.fake)) : undefined
    const config = {
      game: yield* Config.String("ENGINE_GAME").pipe(Config.withDefault(`${homedir()}/kb-scratch/gamecube-decomp-harness-redesign/state/sms`)),
      image: yield* Config.String("ENGINE_IMAGE").pipe(Config.withDefault("gc-worker")),
      commandSeconds: 120,
      model: yield* Config.String("ENGINE_MODEL").pipe(Config.withDefault("gpt-6.3-astra")),
      thinking: yield* Config.schema(Schema.Literals(["low", "medium", "high", "xhigh"]), "ENGINE_THINKING").pipe(Config.withDefault("high")),
      contextWindow: yield* Config.Int("ENGINE_CONTEXT").pipe(Config.withDefault(272000))
    }
    yield* sweep
    let failures = 0
    yield* queue(pending, workers, (job, unavailable) => Effect.gen(function* () {
      const id = journal.start(job)
      console.log(id, job.symbol, "started")
      yield* work(job, id, journal, config, unavailable, fake && scripted(fake)).pipe(
        Effect.matchCause({
          onSuccess: result => {
            journal.end(id, result.status, result)
            console.log(id, result.status)
          },
          onFailure: cause => {
            const error = Cause.pretty(cause)
            journal.event(id, "error", error)
            journal.end(id, "failed", { error })
            console.error(id, error)
            failures++
          }
        })
      )
    }))
    if (failures) return yield* new WorkerError({ message: `${failures} failed jobs.` })
  })
  yield* run.pipe(Effect.provide(Store.layer(path)))
})

program.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ preserveEmptyStrings: true }))), Effect.ensuring(Effect.promise(() => callbacks.dispose())), BunRuntime.runMain)
