import type { Database } from "bun:sqlite"
import { Cause, Effect, Exit, type Fiber } from "effect"
import type { Job } from "../queue"
import { Catalog } from "./report"
import { prepare } from "./schema"

type Reservation = Job & { targetId: number; note: string | null; budget: number | null }
type Slot = { target: number; fiber: Fiber.Fiber<void> }
const workers = (db: Database) => db.query<{ workers: number }, []>("SELECT workers FROM lead_settings").get()!.workers

// Only the engine claims work. Serialize claims with lead edits, not with
// sandbox startup or cleanup. A target stays reserved until its fiber exits.
function claim(db: Database, catalog: Catalog, busy: Map<number, Slot>) {
  return db.transaction(() => {
    const places = workers(db)
    if (places <= busy.size) return
    let place = 1
    while (busy.has(place)) place++
    for (;;) {
      const row = db.query<Reservation, []>(`
        SELECT id targetId,unit,symbol,source,note,budget FROM lead_target q WHERE state='waiting'
          AND NOT EXISTS (SELECT 1 FROM lead_target WHERE source=q.source AND state='active')
        ORDER BY id LIMIT 1`).get()
      if (!row) return
      const { targetId, budget, note, ...target } = row
      if (catalog.open(target)?.source !== target.source) {
        db.run("UPDATE lead_target SET state='obsolete' WHERE id=?", [targetId])
        continue
      }
      db.run("UPDATE lead_target SET state='active' WHERE id=?", [targetId])
      const waiting = db.query<{ n: number }, []>("SELECT count(*) n FROM lead_target WHERE state='waiting'").get()!.n
      return { job: { ...target, targetId, ...(note && { note }), ...(budget && { budget_minutes: budget }) },
        place, places, waiting }
    }
  }).immediate()
}

export const runContinuously = <R>(db: Database, game: string, initial: number | undefined,
  run: (job: Job, unavailable: (down: boolean) => void, place: number, waiting: number, places: number) => Effect.Effect<void, never, R>
) => Effect.gen(function* () {
  const catalog = yield* Effect.try(() => new Catalog(db, game))
  yield* Effect.try(() => {
    catalog.refresh()
    prepare(db, game)
    // journal.recover has closed any interrupted job. A crash just before
    // dispatch has no job yet. Never replay an explicit stop or a closed result.
    db.transaction(() => {
      db.run(`UPDATE lead_target SET state='done' WHERE state='active' AND
        (stop=1 OR job IN (SELECT id FROM job WHERE status!='interrupted'))`)
      db.run("UPDATE lead_target SET state='waiting', job=NULL WHERE state='active'")
      db.run("UPDATE lead_settings SET owner=?, workers=coalesce(?,workers)", [process.pid, initial ?? null])
    }).immediate()
  })
  yield* Effect.addFinalizer(() => Effect.sync(() => db.run("UPDATE lead_settings SET owner=NULL")))
  const busy = new Map<number, Slot>()
  const paused = new Set<number>()
  for (;;) {
    for (const [place, slot] of busy) {
      const ended = slot.fiber.pollUnsafe()
      if (!ended) continue
      if (Exit.isFailure(ended) && !Cause.hasInterruptsOnly(ended.cause)) return yield* Effect.failCause(ended.cause)
      db.run("UPDATE lead_target SET state='done' WHERE id=?", [slot.target])
      busy.delete(place)
      paused.delete(place)
    }
    for (const row of db.query<{ id: number }, []>("SELECT id FROM lead_target WHERE state='active' AND stop=1").all()) {
      for (const slot of busy.values()) if (slot.target === row.id) slot.fiber.interruptUnsafe()
    }
    if (!paused.size && busy.size < workers(db) && db.query("SELECT 1 FROM lead_target WHERE state='waiting'").get()) {
      yield* Effect.try(() => catalog.refresh()).pipe(Effect.retry({ times: 5, delay: 200 }))
      while (!paused.size) {
        const next = claim(db, catalog, busy)
        if (!next) break
        const { job, place, places, waiting } = next
        const unavailable = (down: boolean) => { if (down) paused.add(place); else paused.delete(place) }
        const fiber = yield* Effect.forkScoped(run(job, unavailable, place, waiting, places), { startImmediately: true })
        busy.set(place, { target: job.targetId, fiber })
      }
    }
    yield* Effect.sleep(200)
  }
}).pipe(Effect.scoped)
