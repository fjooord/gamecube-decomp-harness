import { heldCount } from "../held"
import type { Database } from "bun:sqlite"
import { sameOwner } from "./schema"
import type { Catalog } from "./report"
import { gained, lost, reviewClass } from "../store"

export function signal(db: Database, catalog: Catalog) {
  catalog.refresh()
  const { waiting, fault } = db.query<{ waiting: number; fault: number }, []>(`SELECT
    (SELECT count(*) FROM lead_target WHERE state='waiting') waiting,
    coalesce((SELECT max(seq) FROM lead_fault),0) fault`).get()!
  return { waiting, fault, refused: catalog.refused.at(-1)?.seq ?? 0 }
}

export function status(db: Database, catalog: Catalog, offset = 0) {
  const hour = Date.now() - 3600000
  const { waiting, ...cursor } = signal(db, catalog)
  const settings = db.query<{ workers: number; per_file?: number; owner: number | null; owner_start?: string }, []>("SELECT * FROM lead_settings").get()!
  const { busy } = db.query<{ busy: number }, []>("SELECT count(*) busy FROM job WHERE ended IS NULL").get()!
  const recent = catalog.refused.filter(r => r.at >= hour)
  return {
    held: heldCount(db), game: catalog.progress(), online: sameOwner(settings.owner, settings.owner_start ?? null),
    workers: settings.workers, per_file: settings.per_file ?? 1, busy, free: Math.max(0, settings.workers - busy), waiting, cursor,
    lastHour: {
      results: db.query(`SELECT status,count(*) jobs FROM job WHERE ended>=? GROUP BY status`).all(hour),
      classes: db.query(`SELECT class,count(*) jobs FROM (SELECT ${reviewClass} class FROM job WHERE ended>=?)
        WHERE class IS NOT NULL GROUP BY class ORDER BY class`).all(hour),
      scores: db.query(`SELECT count(*) FILTER(WHERE result->>'$.check.score_after'=100) exact,
        coalesce(sum(${gained}),0) gained, coalesce(sum(${lost}),0) lost,
        count(*) FILTER(WHERE result->>'$.origin'='search' AND result->>'$.check.integrated' IS NOT NULL) search,
        count(*) FILTER(WHERE result->>'$.check.code_right'=1 AND result->>'$.check.integrated' IS NOT NULL) codeRight,
        count(*) FILTER(WHERE result->>'$.check.code_gain'=1 AND result->>'$.check.integrated' IS NOT NULL) codeGain,
        count(*) FILTER(WHERE result->>'$.check.repair'=1 AND result->>'$.check.integrated' IS NOT NULL) repairs,
        count(*) FILTER(WHERE result->>'$.check.score_after'<100 AND result->>'$.check.integrated' IS NULL) partial FROM job
        WHERE ended>=? AND result->>'$.check.status'='passed'`).get(hour),
      tokens: db.query(`SELECT coalesce(sum(fresh),0) newInput, coalesce(sum(cached),0) cachedInput,
        coalesce(sum(output),0) output FROM lead_usage WHERE minute>=?`).get(Math.floor(hour / 60000)),
      faults: db.query("SELECT kind,count(*) n FROM lead_fault WHERE at>=? GROUP BY kind").all(hour),
      latestFaults: db.query("SELECT job,kind,at FROM lead_fault WHERE at>=? ORDER BY seq DESC LIMIT 5").all(hour),
      refused: recent.length, latestRefused: recent.slice(-3).map(r => ({ job: r.job,
        reason: "reason" in r.result && (r.result.detail ?? r.result.reason) }))
    },
    stalled: db.query(`SELECT id,symbol,initial,best,coalesce(CASE WHEN best>coalesce(initial,0) THEN improved END,started) since FROM job j JOIN lead_attempt a ON a.job=j.id
      WHERE ended IS NULL AND since<? ORDER BY since LIMIT 10`).all(Date.now() - 180000),
    next: offset + 10 < busy ? offset + 10 : null,
    running: db.query(`SELECT id,symbol,${gained} gained,${lost} lost FROM job WHERE ended IS NULL ORDER BY started,rowid LIMIT 10 OFFSET ?`).all(offset),
    latest: db.query(`SELECT id,symbol,status,${reviewClass} class,${gained} gained,${lost} lost FROM job WHERE ended IS NOT NULL ORDER BY ended DESC LIMIT 5`).all()
  }
}

export function job(db: Database, id: string) {
  const row = db.query(`SELECT id,unit,symbol,source,started,ended,status,initial,best,result->>'$.origin' origin,substr(note,1,3000) note,
    ${reviewClass} class,${gained} gained,${lost} lost,
    substr(coalesce(result->>'$.error',result->>'$.reason',result->>'$.stoppedBy',status),1,300) reason,
    CASE WHEN result->>'$.check.status'='passed' THEN result->>'$.check.score_after' END savedScore FROM job j JOIN lead_attempt a ON a.job=j.id WHERE j.id=?`).get(id)
  if (!row) throw new Error("Use an id from status.running or status.latest, or lastJob on a previously tried target.")
  const ideas = db.query(`SELECT substr(idea,1,160) idea,max(score) best,count(*) tests
    FROM test WHERE job=? GROUP BY idea ORDER BY max(rowid) DESC LIMIT 12`).all(id)
  const checks = db.query(`SELECT kind,at,data->>'$.status' status,data->>'$.score_before' before,
    data->>'$.score_after' after,data->>'$.verdict' verdict,data->>'$.class' class,
    data->>'$.evidence' evidence,data->>'$.hint' hint,
    substr(coalesce(data->>'$.why',data->>'$.result.detail',data->>'$.result.reason',data->>'$.reasons',data->>'$.reason'),1,240) reason
    FROM event WHERE job=? AND kind IN ('check','review','integration') ORDER BY rowid DESC LIMIT 12`).all(id)
  return { ...row, ideas, checks }
}

export function followUps(db: Database, done: number | undefined, offset: number, limit: number) {
  if (done && !db.run(`INSERT OR IGNORE INTO lead_done SELECT rowid,? FROM follow_up WHERE rowid=?`,
    [Date.now(), done]).changes && !db.query("SELECT 1 FROM lead_done WHERE id=?").get(done))
    throw new Error("List follow_ups first and use the numeric id.")
  return db.query(`SELECT f.rowid id,f.job,substr(f.data->>'$.subject',1,160) subject,
    substr(f.data->>'$.why',1,350) why,d.at done FROM follow_up f LEFT JOIN lead_done d ON f.rowid=d.id
    ORDER BY d.at IS NULL DESC,f.rowid DESC LIMIT ? OFFSET ?`).all(limit, offset)
}
