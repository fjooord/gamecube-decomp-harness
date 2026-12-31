import type { Database } from "bun:sqlite"
import { Cause, Effect, Exit, type Fiber, Scope } from "effect"
import type { Job } from "../queue"
import { Catalog } from "./report"
import { prepare, sameOwner } from "./schema"
import { started } from "../agent-home"
import { Journal } from "../store"

export type Pending = Job & { imported?: { patch: string; note: string; from: string } }
type Reservation = Omit<Job, "note" | "retryOf"> & {
  targetId: number; note: string | null; budget: number | null; imported: string | null; retryOf: string | null
}
type Slot = { target: number; fiber: Fiber.Fiber<void> }
const workers = (db: Database) => db.query<{ workers: number }, []>("SELECT workers FROM lead_settings").get()!.workers

// An online import only reserves work. The process that owns the shared
// game performs the same check, review and publication as a batch import.
export function enqueueImports(db: Database, jobs: readonly Pending[], scripted: boolean) {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='lead_settings'").get()) return false
  return db.transaction(() => {
    const owner = db.query<{ owner: number | null; owner_start: string | null; scripted: number }, []>(
      "SELECT * FROM lead_settings").get()
    if (!owner || !sameOwner(owner.owner, owner.owner_start)) return false
    if (+scripted !== owner.scripted) throw new Error("Match the running engine's --fake setting.")
    let added = 0
    for (const { unit, symbol, source, imported } of jobs) {
      if (!imported) throw new Error("An import needs a patch.")
      added += db.run(`INSERT INTO lead_target(unit,symbol,source,note,imported)
        SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM lead_target
          WHERE state IN ('waiting','active') AND unit=? AND symbol=? AND imported->>'$.patch'=?)`,
        [unit, symbol, source, imported.note, JSON.stringify(imported), unit, symbol, imported.patch]).changes
    }
    return { added }
  }).immediate()
}

// The switch measures already closed jobs. Normal workers integrate before
// closing and handle a refusal themselves. Never schedule those a second time.
function retrySwitched(db: Database, catalog: Catalog) {
  const change = db.query<{ seq: number }, []>("SELECT rowid seq FROM event WHERE kind='switch' LIMIT 1").get()
  if (!change) return
  const refused = db.query<{ job: string; unit: string; symbol: string; reason: string }, [number]>(`
    SELECT e.job,a.unit,j.symbol,e.data->>'$.result.reason' reason
    FROM event e JOIN job j ON j.id=e.job JOIN lead_attempt a ON a.job=j.id
    WHERE e.rowid>? AND e.kind='integration' AND reason IN ('conflict','made others worse') AND e.data->>'$.audit' IS NULL
      AND EXISTS (SELECT 1 FROM event WHERE job=j.id AND kind='closed' AND rowid<e.rowid)
      AND NOT EXISTS (SELECT 1 FROM job later JOIN lead_attempt b ON b.job=later.id
        WHERE later.symbol=j.symbol AND b.unit=a.unit AND later.started>=e.at)
    ORDER BY e.rowid DESC`).all(change.seq)
  for (const row of refused) {
    const open = catalog.open(row)
    if (!open) continue
    db.run(`INSERT INTO lead_target(unit,symbol,source,note,retry_of)
      SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM lead_target
        WHERE unit=? AND symbol=? AND (state IN ('waiting','active') OR retry_of IS NOT NULL))`,
      [row.unit, row.symbol, open.source, `Shared build refusal: ${row.reason}. Adapt the earlier patch to the current game.`,
        row.job, row.unit, row.symbol])
  }
}

// Only an explicit request can spend worker slots on withdrawn matches.
// Keep the event so the request can come on a later, ordinary restart.
export function queueAuditRetries(db: Database, catalog: Catalog) {
  const withdrawn = db.query<{ job: string; unit: string; symbol: string; reason: string; hint: string | null }, []>(`
    SELECT e.job,a.unit,j.symbol,coalesce(e.data->>'$.result.reason',j.result->>'$.check.review.why') reason,
      j.result->>'$.check.review.hint' hint
    FROM event e JOIN job j ON j.id=e.job JOIN lead_attempt a ON a.job=j.id
    WHERE ((e.kind='review' AND e.data->>'$.withdrawn'=1 AND e.data->>'$.verdict'='nudge')
      OR (e.kind='integration' AND e.data->>'$.audit'=1 AND e.data->>'$.result.reason' IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM job later JOIN lead_attempt b ON b.job=later.id
        WHERE later.symbol=j.symbol AND b.unit=a.unit AND later.started>=e.at)
    ORDER BY e.rowid DESC`).all()
  let added = 0
  for (const row of withdrawn) {
    const open = catalog.open(row)
    if (!open) continue
    const note = ["The earlier patch failed an audit. Find a natural alternative.", row.reason, row.hint].filter(Boolean).join(" ")
    added += db.run(`INSERT INTO lead_target(unit,symbol,source,note,retry_of)
      SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM lead_target
        WHERE retry_of=? OR (unit=? AND symbol=? AND state IN ('waiting','active')))`,
      [row.unit, row.symbol, open.source, note, row.job, row.job, row.unit, row.symbol]).changes
  }
  return added
}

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
        SELECT id targetId,unit,symbol,source,note,budget,imported,retry_of retryOf FROM lead_target q WHERE state='waiting'
          AND NOT EXISTS (SELECT 1 FROM lead_target WHERE source=q.source AND state='active')
          AND (imported IS NULL OR (SELECT count(*) FROM lead_target WHERE state='active' AND imported IS NOT NULL)<4)
        ORDER BY imported IS NULL,id LIMIT 1`).get()
      if (!row) return
      const { targetId, budget, note, imported, retryOf, ...target } = row
      if (catalog.open(target)?.source !== target.source) {
        db.run("UPDATE lead_target SET state='obsolete' WHERE id=?", [targetId])
        continue
      }
      db.run("UPDATE lead_target SET state='active' WHERE id=?", [targetId])
      const waiting = db.query<{ n: number }, []>("SELECT count(*) n FROM lead_target WHERE state='waiting'").get()!.n
      return { job: { ...target, targetId, ...(note && { note }), ...(budget && { budget_minutes: budget }),
          ...(retryOf && { retryOf }), ...(imported && { imported: JSON.parse(imported) }) },
        place, places, waiting }
    }
  }).immediate()
}

export const runContinuously = <R>(db: Database, game: string, initial: number | undefined,
  run: (job: Pending, unavailable: (down: boolean) => void, place: number, waiting: number, places: number) => Effect.Effect<void, never, R>,
  scripted = false, requeueNudges = false
) => Effect.gen(function* () {
  const catalog = yield* Effect.try(() => new Catalog(db, game))
  yield* Effect.try(() => {
    catalog.refresh()
    prepare(db, game)
    // The writer lock is held through cleanup. A live PID alone can belong to
    // another process after a crash. Close abandoned jobs before requeueing.
    db.transaction(() => {
      const previous = db.query<{ owner: number | null; owner_start: string | null }, []>(
        "SELECT owner,owner_start FROM lead_settings").get()!
      if (sameOwner(previous.owner, previous.owner_start))
        throw new Error("Another engine owns this journal. Connect with engine lead.")
      new Journal(db).recover(() => false)
      db.run(`UPDATE lead_target SET state='done' WHERE state='active' AND EXISTS
        (SELECT 1 FROM job WHERE id=lead_target.job AND ended IS NOT NULL AND (status!='interrupted' OR lead_target.stop=1))`)
      db.run("UPDATE lead_target SET state='waiting', job=NULL WHERE state='active'")
      if (requeueNudges) console.log("Queued", queueAuditRetries(db, catalog), "audit retries")
      retrySwitched(db, catalog)
      if (db.query("SELECT 1 FROM lead_target,lead_settings WHERE state='waiting' AND imported IS NOT NULL AND scripted!=?").get(+scripted))
        throw new Error("Restart with the same --fake setting to finish queued imports.")
      db.run("UPDATE lead_settings SET owner=?, owner_start=?, workers=coalesce(?,workers), scripted=?",
        [process.pid, process.platform === "linux" ? started(process.pid) : null, initial ?? null, +scripted])
    }).immediate()
  })
  yield* Effect.addFinalizer(() => Effect.sync(() => db.run("UPDATE lead_settings SET owner=NULL,owner_start=NULL")))
  // Signal every worker together. Each still owns its box until deletion
  // completes, and the writer lock outlives the entire pool.
  const pool = yield* Scope.fork(yield* Effect.scope, "parallel")
  const busy = new Map<number, Slot>()
  const paused = new Set<number>()
  for (;;) {
    for (const [place, slot] of busy) {
      const ended = slot.fiber.pollUnsafe()
      if (!ended) continue
      if (Exit.isFailure(ended) && !Cause.hasInterruptsOnly(ended.cause)) return yield* Effect.failCause(ended.cause)
      const closed = db.run(`UPDATE lead_target SET state='done' WHERE id=? AND EXISTS
        (SELECT 1 FROM job WHERE id=lead_target.job AND ended IS NOT NULL)`, [slot.target])
      if (!closed.changes) throw new Error("Worker exited without closing its job. Restart the engine to recover it.")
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
        const fiber = yield* Effect.forkIn(run(job, unavailable, place, waiting, places), pool, { startImmediately: true })
        busy.set(place, { target: job.targetId, fiber })
      }
    }
    yield* Effect.sleep(200)
  }
}).pipe(Effect.scoped)
