import type { Database } from "bun:sqlite"
import { importApproval } from "./jobs"
import type { Job } from "./queue"
import { Journal } from "./store"

export const heldCount = (db: Database) =>
  db.query<{ n: number }, []>("SELECT count(*) n FROM job WHERE status='held'").get()!.n

// Also works on journals created by a batch run before the lead index exists.
export function isHeld(db: Database, { unit, symbol }: Pick<Job, "unit" | "symbol">) {
  return !!db.query(`SELECT 1 FROM job j WHERE status='held' AND symbol=? AND
    (SELECT data->>'$.unit' FROM event WHERE job=j.id AND kind='start' LIMIT 1)=? LIMIT 1`).get(symbol, unit)
}

const select = `SELECT id job,symbol,source,
  (SELECT data->>'$.unit' FROM event WHERE job=j.id AND kind='start' LIMIT 1) unit,
  (SELECT data FROM event WHERE job=j.id AND kind='review' ORDER BY rowid DESC LIMIT 1) data
  FROM job j WHERE status='held'`
type Row = { job: string; symbol: string; source: string; unit: string; data: string }

export function held(db: Database, offset = 0, limit = 10) {
  const rows = db.query<Row, [number, number]>(select + " ORDER BY j.rowid LIMIT ? OFFSET ?").all(limit, offset)
  const retry = db.query("SELECT 1 FROM sqlite_master WHERE name='lead_target'").get() ? db.query<{
    target: number; state: string; reason: string; job: string | null; status: string | null; reading: string | null
  }, [string]>(`
    SELECT t.id target,t.state,q.data->>'$.reason' reason,t.job,j.status,
      (SELECT data FROM event WHERE job=t.job AND kind='review' ORDER BY rowid DESC LIMIT 1) reading
    FROM event q JOIN lead_target t ON t.id=q.data->>'$.target' LEFT JOIN job j ON j.id=t.job
    WHERE q.job=? AND q.kind='held-review-queued' ORDER BY q.rowid DESC LIMIT 1`) : undefined
  const total = heldCount(db)
  return { total, next: limit > 0 && offset + limit < total ? offset + limit : null,
    items: rows.map(({ data, ...job }) => {
      const attempt = retry?.get(job.job)
      return { ...job, ...JSON.parse(data), ...(attempt && { retry: { ...attempt, reading: attempt.reading && JSON.parse(attempt.reading) } }) }
    }) }
}

// Only this transaction can authorize a settled import. The public import
// schema drops unknown fields. Never derive an approval from a note or path.
export function settle(db: Database, id: string, decision: string, reason: string) {
  if (!reason.trim() || (decision !== "accept" && decision !== "refuse"))
    throw new Error("Give a held job, accept or refuse, and a reason.")
  return db.transaction(() => {
    const row = db.query<Row, [string]>(select + " AND id=?").get(id)
    if (!row) throw new Error("The job is not held.")
    const { patch, second, code_right, code_gain, repair, support, commit } = JSON.parse(row.data)
    const journal = new Journal(db)
    const indexed = db.query("SELECT 1 FROM sqlite_master WHERE name='lead_target'").get()
    if (indexed && db.query(`SELECT 1 FROM event q JOIN lead_target t ON t.id=q.data->>'$.target'
        WHERE q.job=? AND q.kind='held-review-queued' AND t.state IN ('waiting','active')`).get(id))
      throw new Error("A review retry is pending for this hold.")
    if (indexed) db.run("UPDATE lead_target SET state='obsolete' WHERE state='waiting' AND imported IS NULL AND unit=? AND symbol=?",
      [row.unit, row.symbol])
    if (decision === "accept") {
      if (!indexed)
        throw new Error("Initialize the persistent queue with engine index before accepting a hold.")
      const imported = { patch, from: id, settledJob: id, note: reason, code_right, code_gain, repair, support,
        allow: importApproval(db, id) }
      db.run("INSERT INTO lead_target(unit,symbol,source,note,imported) VALUES(?,?,?,?,?)",
        [row.unit, row.symbol, row.source, reason, JSON.stringify(imported)])
    } else {
      journal.event(id, "review", { function: row.symbol, patch, commit, verdict: "nudge",
        why: reason, lines: second?.lines ?? [], by: "audit", ms: 0 })
    }
    const status = decision === "accept" ? "settled" : "clue"
    db.run("UPDATE job SET status=? WHERE id=?", [status, id])
    journal.event(id, "settled", { decision, reason, status })
    return { job: id, decision, queued: decision === "accept" }
  }).immediate()
}
