import { Effect, Latch } from "effect"
import type { Effort } from "./model"

export type Job = { model?: string; effort?: Effort; symbol: string; source: string; unit: string; budget_minutes?: number; note?: string; targetId?: number; retryOf?: string }

// File and unit are separate because one unit can share a symbol with another.
export const targetArgs = (job: Job) => ["--function", job.symbol, "--unit", job.unit]

// Each slot takes the oldest runnable job. Check and reserve the file together,
// without yielding. A release wakes all slots, including those waiting on files.
export const queue = <T extends Job, R = never>(
  jobs: readonly T[], workers: number,
  run: (job: T, unavailable: (down: boolean) => void, place: number, waiting: number) => Effect.Effect<void, never, R>
) => Effect.gen(function* () {
  const pending = [...jobs]
  const files = new Set<string>()
  const waiting = new Set<T>()
  const changed = yield* Latch.make()
  const slot = (place: number) => Effect.gen(function* () {
    while (pending.length) {
      const index = waiting.size ? -1 : pending.findIndex(job => !files.has(job.source))
      if (index < 0) {
        changed.closeUnsafe()
        yield* changed.await
        continue
      }
      const [job] = pending.splice(index, 1)
      files.add(job.source)
      const unavailable = (down: boolean) => {
        if (down) waiting.add(job)
        else if (waiting.delete(job)) changed.openUnsafe()
      }
      yield* run(job, unavailable, place, pending.length).pipe(Effect.ensuring(Effect.sync(() => {
        waiting.delete(job)
        files.delete(job.source)
        changed.openUnsafe()
      })))
    }
  })
  yield* Effect.all(Array.from({ length: Math.min(jobs.length, workers) }, (_, i) => slot(i + 1)), {
    concurrency: "unbounded", discard: true
  })
})
