import type { Database } from "bun:sqlite"
import { Schema } from "effect"
import { compareParts, frameParts } from "./frame-parts"
import type { Catalog } from "./lead/report"
import { sameEdits } from "./pair"
import type { Journal } from "./store"

const natural = Schema.Struct({
  verdict: Schema.Literal("natural"), class: Schema.Literals(["supported", "plausible"]),
  lines: Schema.Tuple([]), why: Schema.NonEmptyString, frame_parts: Schema.optionalKey(Schema.Unknown),
  by: Schema.optionalKey(Schema.Never), hint: Schema.optionalKey(Schema.Never)
})
const missing = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  verdict: Schema.Literal("held"), why: Schema.Literal("no second reading"), first: natural,
  by: Schema.optionalKey(Schema.Never), settledJob: Schema.optionalKey(Schema.Never),
  second: Schema.optionalKey(Schema.Never), disputedParts: Schema.optionalKey(Schema.Never),
  unsupportedParts: Schema.optionalKey(Schema.Never), frameParts: Schema.optionalKey(frameParts),
  patch: Schema.NonEmptyString, code_right: Schema.optionalKey(Schema.Boolean), code_gain: Schema.optionalKey(Schema.Boolean),
  repair: Schema.optionalKey(Schema.Boolean), support: Schema.optionalKey(Schema.String)
}).check(Schema.makeFilter(({ first, frameParts: parts }) =>
  !parts || !compareParts(parts, first.frame_parts, first.frame_parts).unsupported.length))))

// The reason alone is free text. Require the engine's original checkpoint,
// the matching check and an affirmative answer for every measured part.
function candidate(db: Database, id: string) {
  const row = db.query<{ unit: string; symbol: string; source: string; review: number; data: string; note: string; local: number }, [string]>(`
    SELECT a.unit,j.symbol,j.source,r.rowid review,r.data,c.data->>'$.reason' note,
      NOT EXISTS(SELECT 1 FROM event WHERE job=j.id AND kind='import') local
    FROM job j JOIN lead_attempt a ON a.job=j.id
    JOIN event r ON r.rowid=(SELECT max(rowid) FROM event WHERE job=j.id AND kind='review')
    JOIN event p ON p.rowid=(SELECT max(rowid) FROM event WHERE job=j.id AND kind='review-pending')
    JOIN event c ON c.rowid=(SELECT max(rowid) FROM event WHERE job=j.id AND kind='check')
    WHERE j.id=? AND j.status='held' AND j.ended IS NOT NULL AND c.rowid<p.rowid AND p.rowid<r.rowid
      AND c.data->>'$.status'='passed' AND json_type(c.data,'$.reason')='text'
      AND c.data->>'$.patch'=r.data->>'$.patch' AND p.data->>'$.patch'=r.data->>'$.patch'
      AND p.data->>'$.function'=j.symbol AND r.data->>'$.function'=j.symbol
      AND p.data->>'$.commit'=r.data->>'$.commit' AND c.data->>'$.commit'=r.data->>'$.commit'
      AND p.data->>'$.first'=r.data->>'$.first' AND p.data->>'$.frameParts' IS r.data->>'$.frameParts'
      AND NOT EXISTS(SELECT 1 FROM event WHERE job=j.id AND kind='review' AND rowid<r.rowid
        AND data->>'$.patch'=r.data->>'$.patch' AND data->>'$.verdict'!='natural')
      AND NOT EXISTS(SELECT 1 FROM event WHERE job=j.id AND kind='held-review-ended' AND data->>'$.retryable'=0)
      AND NOT EXISTS(SELECT 1 FROM job other JOIN lead_attempt b ON b.job=other.id
        WHERE other.id!=j.id AND other.status='held' AND other.symbol=j.symbol AND b.unit=a.unit)`).get(id)
  if (!row) return
  const decoded = missing(row.data)
  if (decoded._tag === "None") return
  const { patch, code_right, code_gain, repair, support } = decoded.value
  // Build an ordinary import from an allowlist. The operator's reason belongs
  // in the audit trail, not in either reader's input.
  const imported = { from: id, reviewRetry: true, patch, note: row.note, code_right, code_gain, repair, support,
    ...((row.local || (repair && !support)) && { extracted: true }) }
  return { unit: row.unit, symbol: row.symbol, source: row.source, review: row.review, imported }
}

export function retryHeldReview(journal: Journal, catalog: Catalog, id: string, reason: string) {
  const { db } = journal
  catalog.refresh()
  return db.transaction(() => {
    const row = candidate(db, id)
    if (!row || !reason.trim()) throw new Error("Use a held job missing only the second reading, with a positive first reading and a reason.")
    const { unit, symbol, source, review, imported } = row
    if (catalog.open(row)?.source !== source) throw new Error("The original target is no longer open.")
    if (db.query("SELECT 1 FROM lead_settings WHERE scripted=1").get()) throw new Error("A review retry requires real readers.")
    if (db.query("SELECT 1 FROM lead_target WHERE unit=? AND symbol=? AND state IN ('waiting','active')").get(unit, symbol))
      throw new Error("Work is already pending for this target.")
    const target = Number(db.run("INSERT INTO lead_target(unit,symbol,source,note,imported,retry_of) VALUES(?,?,?,?,?,?)",
      [unit, symbol, source, reason, JSON.stringify(imported), id]).lastInsertRowid)
    journal.event(id, "held-review-queued", { target, review, reason })
    return { job: id, target, queued: true }
  }).immediate()
}

// Only the exact reservation made by the lead can cross a still-open hold.
export function validRetry(db: Database, row: {
  targetId: number; retryOf: string | null; unit: string; symbol: string; source: string; imported: string | null
}) {
  if (!row.retryOf) return false
  const original = candidate(db, row.retryOf)
  return !!original && original.unit === row.unit && original.symbol === row.symbol && original.source === row.source &&
    JSON.stringify(original.imported) === row.imported && !!db.query(`SELECT 1 FROM event WHERE rowid=(
      SELECT max(rowid) FROM event WHERE job=? AND kind='held-review-queued')
      AND data->>'$.target'=? AND data->>'$.review'=? AND (SELECT scripted FROM lead_settings)=0`)
      .get(row.retryOf, row.targetId, original.review)
}

// Run inside Journal.end, including recovery. A second timeout, disagreement
// or interruption keeps exactly one open hold. Never grant an audit decision.
export function finishHeldReview(journal: Journal, id: string, status: string) {
  const { db } = journal
  const request = db.query<{ parent: string; target: number; review: number }, [string]>(`
    SELECT q.job parent,q.data->>'$.target' target,q.data->>'$.review' review
    FROM event s JOIN event q ON q.job=s.data->>'$.retryOf'
    WHERE s.job=? AND s.kind='start' AND q.kind='held-review-queued'
      AND q.data->>'$.target'=s.data->>'$.targetId'`).get(id)
  if (!request) return status
  const { parent, target } = request
  const row = db.query<{ data: string }, [string]>(
    "SELECT data FROM event WHERE job=? AND kind='review' ORDER BY rowid DESC LIMIT 1").get(id)
  const original = candidate(db, parent)
  const published = status === "passed" && original?.review === request.review && db.query<{ patch: string }, [string]>(`
    SELECT j.result->>'$.check.patch' patch FROM job j
    JOIN event r ON r.rowid=(SELECT max(rowid) FROM event WHERE job=j.id AND kind='review')
    JOIN event i ON i.rowid=(SELECT max(rowid) FROM event WHERE job=j.id AND kind='integration')
    WHERE j.id=? AND j.result->>'$.check.status'='passed' AND j.result->>'$.check.fresh'=1
      AND j.result->>'$.check.integrated'=i.data->>'$.result.revision' AND r.rowid<i.rowid
      AND r.data->>'$.patch'=j.result->>'$.check.patch' AND r.data->>'$.verdict'='natural'
      AND r.data->>'$.by' IS NULL AND r.data->>'$.settledJob' IS NULL
      AND r.data->>'$.first.verdict'='natural' AND r.data->>'$.second.verdict'='natural'`).get(id)
  const resolved = !!published && sameEdits(original.imported.patch, published.patch)
  if (resolved) db.run("UPDATE job SET status='retried' WHERE id=? AND status='held'", [parent])
  const next = status === "held" && row && missing(row.data)
  const retryable = !!next && next._tag === "Some" && original?.review === request.review &&
    sameEdits(original.imported.patch, next.value.patch)
  journal.event(parent, "held-review-ended", { target, job: id, status, resolved, retryable })
  return status === "held" ? "retry-held" : status
}
