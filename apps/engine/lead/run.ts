import { isHeld } from "../held"
import { validRetry } from "../held-retry"
import type { Database } from "bun:sqlite"
import { Cause, Effect, Exit, type Fiber, Scope } from "effect"
import type { Approval, Takeout } from "../jobs"
import { normalizeLanes, parseLanes, type Effort, type ModelConfig, type WorkerLane } from "../model"
import type { Job } from "../queue"
import { Catalog, key } from "./report"
import { prepare, sameOwner } from "./schema"
import { started } from "../agent-home"
import { Journal } from "../store"

export type Pending = Job & { imported?: { patch: string; note: string; from: string; allow?: Approval; takeout?: Takeout; settledJob?: string; support?: string; fact?: string; repair?: boolean; code_right?: boolean; code_gain?: boolean; extracted?: boolean; factsRetry?: boolean; reviewRetry?: boolean } }
type Reservation = Omit<Job, "note" | "retryOf" | "effort" | "model"> & {
  effort: Effort | null
  model: string | null; targetId: number; note: string | null; budget: number | null; imported: string | null; retryOf: string | null
}
type Slot = { target: number; model: string; fiber: Fiber.Fiber<void> }
const workers = (db: Database) => db.query<{ workers: number }, []>("SELECT workers FROM lead_settings").get()!.workers
const storedLanes = (db: Database) => {
  const raw = db.query<{ lanes: string | null }, []>("SELECT lanes FROM lead_settings").get()?.lanes
  return raw ? parseLanes(raw) : undefined
}

// The current job still owns its slot. Queue the same repair behind it once,
// retaining its private support and approval across restarts.
export function requeueRepair(db: Database, { unit, symbol, source, imported }: Pending) {
  if (!imported?.repair || !imported.factsRetry) throw new Error("Expected a repair retry.")
  db.run(`INSERT INTO lead_target(unit,symbol,source,note,imported,retry_of)
    SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM lead_target
      WHERE state='waiting' AND unit=? AND symbol=? AND imported->>'$.patch'=?)`,
    [unit, symbol, source, imported.note, JSON.stringify(imported), imported.from, unit, symbol, imported.patch])
}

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
      if (isHeld(db, { unit, symbol })) continue
      added += db.run(`INSERT INTO lead_target(unit,symbol,source,note,imported)
        SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM lead_target
          WHERE state IN ('waiting','active') AND unit=? AND symbol=? AND imported->>'$.patch'=?)`,
        [unit, symbol, source, imported.note, JSON.stringify(imported), unit, symbol, imported.patch]).changes
    }
    return { added }
  }).immediate()
}

// The first switch measured closed jobs. Later audits can also withdraw
// previously accepted jobs. A later withdrawal overrides a stale conflict.
function retrySwitched(db: Database, catalog: Catalog, requeueNudges: boolean) {
  const change = db.query<{ seq: number }, []>("SELECT rowid seq FROM event WHERE kind='switch' ORDER BY rowid LIMIT 1").get()
  if (!change) return
  type Retry = { effort: Effort | null; job: string; unit: string; symbol: string; reason: string; hint: string | null; audit: number }
  const refused = db.query<Retry, [number]>(`
    SELECT e.job,a.unit,j.symbol,
      coalesce((SELECT data->>'$.thinking' FROM event WHERE job=j.id AND kind='model' LIMIT 1),
        (SELECT data->>'$.effort' FROM event WHERE job=j.id AND kind='start' LIMIT 1)) effort,
      coalesce(e.data->>'$.result.reason',j.result->>'$.check.review.why') reason,
      j.result->>'$.check.review.hint' hint, e.kind='review' OR coalesce(e.data->>'$.audit',0) audit
    FROM event e JOIN job j ON j.id=e.job JOIN lead_attempt a ON a.job=j.id
    WHERE e.rowid>? AND ((e.kind='review' AND e.data->>'$.withdrawn'=1 AND e.data->>'$.verdict'='nudge')
      OR (e.kind='integration' AND e.data->>'$.result.reason' IS NOT NULL AND
        (e.data->>'$.audit'=1 OR (reason IN ('conflict','made others worse') AND
          EXISTS (SELECT 1 FROM event WHERE job=j.id AND kind='closed' AND rowid<e.rowid)))))
      AND NOT EXISTS (SELECT 1 FROM job later JOIN lead_attempt b ON b.job=later.id
        WHERE later.symbol=j.symbol AND b.unit=a.unit
          AND EXISTS (SELECT 1 FROM event s WHERE s.job=later.id AND s.kind='start' AND s.rowid>e.rowid)
          AND (NOT audit OR NOT EXISTS (SELECT 1 FROM lead_target t WHERE t.job=later.id AND t.imported IS NOT NULL)))
    ORDER BY e.rowid DESC`).all(change.seq)
  const seen = new Set<string>()
  let added = 0
  for (const row of refused) {
    if (seen.has(key(row))) continue
    seen.add(key(row))
    if (row.audit && !requeueNudges) continue
    const open = catalog.open(row)
    if (!open) continue
    const note = row.audit ? ["The earlier patch failed an audit. Find a natural alternative.", row.reason, row.hint]
      .filter(Boolean).join(" ") : `Shared build refusal: ${row.reason}. Adapt the earlier patch to the current game.`
    // An audit retry waits for pending imports. claim() retires it if an
    // import solves the function. A failed import still merits the attempt.
    const result = db.run(`INSERT INTO lead_target(unit,symbol,source,note,retry_of,effort)
      SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM lead_target WHERE unit=? AND symbol=? AND
        ((state IN ('waiting','active') AND (?=0 OR imported IS NULL)) OR retry_of=?))`,
      [row.unit, row.symbol, open.source, note, row.job, row.effort, row.unit, row.symbol, row.audit, row.job])
    if (row.audit) added += result.changes
  }
  if (requeueNudges) console.log("Queued", added, "audit retries")
}

// Only the engine claims work. Serialize claims with lead edits, not with
// sandbox startup or cleanup. A target stays reserved until its fiber exits.
function claim(db: Database, catalog: Catalog, busy: Map<number, Slot>, configured?: readonly WorkerLane[]) {
  return db.transaction(() => {
    const places = workers(db)
    if (places <= busy.size) return
    let place = 1
    while (busy.has(place)) place++
    const globalModel = db.query<{ model: string | null }, []>("SELECT model FROM lead_settings").get()?.model ?? ""
    const activeByModel = new Map<string, number>()
    for (const slot of busy.values()) activeByModel.set(slot.model, (activeByModel.get(slot.model) ?? 0) + 1)
    const laneFor = (model: string | null) => {
      if (!configured?.length) return { model: model ?? globalModel, effort: null as Effort | null }
      const candidates = configured.filter(lane => (!model || lane.model === model) &&
        (activeByModel.get(lane.model) ?? 0) < lane.workers)
      const lane = candidates.sort((a, b) =>
        (activeByModel.get(a.model) ?? 0) - (activeByModel.get(b.model) ?? 0) || a.model.localeCompare(b.model))[0]
      return lane ? { model: lane.model, effort: lane.effort } : undefined
    }
    for (;;) {
      // Finish audits first. Within each queue prefer idle files, then older targets.
      const rows = db.query<Reservation, []>(`
        WITH load AS (SELECT source,count(*) n FROM lead_target WHERE state='active' GROUP BY source)
        SELECT id targetId,unit,symbol,q.source,note,budget,effort,model,imported,retry_of retryOf
        FROM lead_target q LEFT JOIN load USING(source)
        WHERE state='waiting' AND coalesce(load.n,0)<(SELECT per_file FROM lead_settings)
          AND NOT EXISTS (SELECT 1 FROM lead_target WHERE state='active' AND unit=q.unit AND symbol=q.symbol)
          AND (imported IS NULL OR (SELECT count(*) FROM lead_target WHERE state='active' AND imported IS NOT NULL)<4)
        ORDER BY imported->>'$.settledJob' IS NULL, imported IS NULL, load.n, id LIMIT 64`).all()
      if (!rows.length) return
      let row: Reservation | undefined
      let assignment: { model: string; effort: Effort | null } | undefined
      for (const candidate of rows) {
        const selected = laneFor(candidate.model)
        if (selected) { row = candidate; assignment = selected; break }
      }
      if (!row || !assignment) return
      const { targetId, budget, effort, model, note, imported, retryOf, ...target } = row
      const incoming = imported && JSON.parse(imported)
      if (incoming?.reviewRetry ? !validRetry(db, row) : isHeld(db, target)) {
        db.run("UPDATE lead_target SET state='obsolete' WHERE id=?", [targetId])
        continue
      }
      const candidate = incoming?.takeout ? catalog.targets.get(key(target)) : catalog.open(target)
      if (candidate?.source !== target.source) {
        const exact = catalog.targets.get(key(target))?.score === 100
        db.run("UPDATE lead_target SET state=? WHERE id=?", [exact ? "done" : "obsolete", targetId])
        continue
      }
      const assignedEffort = effort ?? assignment.effort
      db.run("UPDATE lead_target SET state='active',model=coalesce(model,?),effort=coalesce(effort,?) WHERE id=?",
        [assignment.model, assignedEffort, targetId])
      const waiting = db.query<{ n: number }, []>("SELECT count(*) n FROM lead_target WHERE state='waiting'").get()!.n
      return { job: { ...target, targetId, model: model ?? assignment.model, ...(assignedEffort && { effort: assignedEffort }), ...(note && { note }), ...(budget && { budget_minutes: budget }),
          ...(retryOf && { retryOf }), ...(imported && { imported: incoming }) },
        place, places, waiting, model: assignment.model }
    }
  }).immediate()
}

export const runContinuously = <R>(db: Database, game: string, initial: number | undefined,
  run: (job: Pending, unavailable: (down: boolean) => void, place: number, waiting: number, places: number) => Effect.Effect<void, never, R>,
  scripted = false, requeueNudges = false,
  config?: Pick<ModelConfig, "model" | "thinking"> & { lanes?: readonly WorkerLane[] }
) => Effect.gen(function* () {
  const catalog = yield* Effect.try(() => new Catalog(db, game))
  const requestedLanes = config?.lanes && normalizeLanes(config.lanes)
  let configuredLanes: readonly WorkerLane[] | undefined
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
      // Each review attempt needs explicit opt-in, even after an interrupted dispatch.
      db.run(`UPDATE lead_target SET state=CASE WHEN job IS NULL THEN 'obsolete' ELSE 'done' END
        WHERE state='active' AND imported->>'$.reviewRetry'=1`)
      db.run(`UPDATE lead_target SET state='done' WHERE state='active' AND EXISTS
        (SELECT 1 FROM job WHERE id=lead_target.job AND ended IS NOT NULL AND (status!='interrupted' OR lead_target.stop=1))`)
      db.run(`UPDATE lead_target SET state='waiting', job=NULL,
        effort=CASE WHEN imported IS NULL THEN coalesce(effort,
          (SELECT data->>'$.thinking' FROM event WHERE job=lead_target.job AND kind='model' LIMIT 1),
          (SELECT thinking FROM lead_settings)) END WHERE state='active'`)
      retrySwitched(db, catalog, requeueNudges)
      if (db.query("SELECT 1 FROM lead_target,lead_settings WHERE state='waiting' AND imported IS NOT NULL AND scripted!=?").get(+scripted))
        throw new Error("Restart with the same --fake setting to finish queued imports.")
      configuredLanes = requestedLanes ?? storedLanes(db)
      const capacity = requestedLanes?.reduce((sum, lane) => sum + lane.workers, 0)
      db.run("UPDATE lead_settings SET owner=?, owner_start=?, workers=coalesce(?,workers), scripted=?, model=?, thinking=?, lanes=coalesce(?,lanes)",
        [process.pid, process.platform === "linux" ? started(process.pid) : null,
          capacity ?? initial ?? null, +scripted, config?.model ?? null, config?.thinking ?? "high",
          requestedLanes ? JSON.stringify(requestedLanes) : null])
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
      const done = () => db.run(`UPDATE lead_target SET state='done' WHERE id=? AND EXISTS
        (SELECT 1 FROM job WHERE id=lead_target.job AND ended IS NOT NULL)`, [slot.target]).changes
      if (!done()) {
        // One job that could not close must not stop the other workers.
        const open = db.query<{ job: string | null }, [number]>("SELECT job FROM lead_target WHERE id=?").get(slot.target)
        if (open?.job) new Journal(db).end(open.job, "failed", { reason: "Worker exited without closing its job." })
        if (!done()) throw new Error("Worker exited without closing its job. Restart the engine to recover it.")
      }
      busy.delete(place)
      paused.delete(place)
    }
    for (const row of db.query<{ id: number }, []>("SELECT id FROM lead_target WHERE state='active' AND stop=1").all()) {
      for (const slot of busy.values()) if (slot.target === row.id) slot.fiber.interruptUnsafe()
    }
    if (!paused.size && busy.size < workers(db) && db.query("SELECT 1 FROM lead_target WHERE state='waiting'").get()) {
      yield* Effect.try(() => catalog.refresh()).pipe(Effect.retry({ times: 5, delay: 200 }))
      configuredLanes = storedLanes(db)
      while (!paused.size) {
        const next = claim(db, catalog, busy, configuredLanes)
        if (!next) break
        const { job, place, places, waiting, model } = next
        const unavailable = (down: boolean) => { if (down) paused.add(place); else paused.delete(place) }
        const fiber = yield* Effect.forkIn(run(job, unavailable, place, waiting, places), pool, { startImmediately: true })
        busy.set(place, { target: job.targetId, model, fiber })
      }
    }
    yield* Effect.sleep(200)
  }
}).pipe(Effect.scoped)
