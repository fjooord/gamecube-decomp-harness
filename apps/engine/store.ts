import { Database } from "bun:sqlite"
import { existsSync, realpathSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { Context, Effect, Layer } from "effect"
import type { Job } from "./queue"
import { finishHeldReview } from "./held-retry"

type Entry = "lesson" | "fact" | "link" | "follow_up"
type Test = { id: string; score: number | null; ms: number; error: string | null; error_kind?: string | null; edits?: unknown }
type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number }
export type Tokens = { new_input: number; cached_input: number; output: number }
export const formatTokens = (t: Tokens) => `${t.new_input} new input, ${t.cached_input} cached input, ${t.output} output tokens`
const tokens = (u: Usage): Tokens => ({
  new_input: u.input + (u.cacheWrite ?? 0), cached_input: u.cacheRead ?? 0, output: u.output
})

// Older journals have the diagnostic but predate gc's explicit error_kind.
function errorKind(test: { error_kind?: string | null; error?: string }) {
  if (test.error_kind !== undefined) return test.error_kind
  if (!test.error) return null
  return /patch (does not apply|failed)|not a unified diff/i.test(test.error) ? "edit" : "compile"
}
type Row = Job & { id: string; status: string; started: number; ended: number | null }
type Event = { at: number; kind: string; data: string; tokens: number }
const tables: Entry[] = ["lesson", "fact", "link", "follow_up"]
// A nudge may have no saved check. The latest review also includes audits.
export const reviewClass = "(SELECT data->>'$.class' FROM event e WHERE e.job=id AND e.kind='review' ORDER BY e.rowid DESC LIMIT 1)"
// Count the current publication once, even if audits replayed it or later withdrew it.
const exactChanges = (condition: string) => `coalesce((SELECT (SELECT count(*) FROM json_each(e.data,'$.result.changes')
    WHERE ${condition})
  FROM event e WHERE e.job=id AND e.kind='integration' AND e.data->>'$.result.revision'=result->>'$.check.integrated'
  ORDER BY e.rowid DESC LIMIT 1),0)`

export const gained = exactChanges("value->>'$.before'<100 AND value->>'$.after'=100")
export const lost = exactChanges("value->>'$.before'=100 AND value->>'$.after'<100")

// A single Bun connection serializes the short writes from all CLI sessions.
export class Store extends Context.Service<Store, Journal>()("engine/Store") {
  static layer = (path: string, readOnly = false) => Layer.effect(this, Effect.acquireRelease(
    Effect.try(() => new Journal(path, readOnly)), journal => Effect.sync(() => journal.db.close())
  ))
}

// Keep the hot path proportional to the number of audit removals, even before the first one.
export const auditHistory = `SELECT j.result->>'$.check.takeout.reason' AS auditRemoval,
      f.value->>'$.from' AS before, f.value->>'$.to' AS after
      FROM event e JOIN job j ON j.id=e.job, json_each(e.data,'$.result.auditProof.falls') f
      WHERE e.kind='integration' AND e.data->>'$.result.auditProof' IS NOT NULL
        AND j.result->>'$.check.integrated'=e.data->>'$.result.revision'
        AND f.value->>'$.unit'=? AND f.value->>'$.function'=? ORDER BY e.rowid DESC LIMIT 5`

export class Journal {
  readonly db: Database

  constructor(path: string | Database, readOnly = false) {
    if (typeof path !== "string") { this.db = path; return }
    // Bun retains the supplied spelling in db.filename, which names the build history.
    if (path !== ":memory:") path = existsSync(path) ? realpathSync(path) : join(realpathSync(dirname(path)), basename(path))
    const db = this.db = new Database(path, { create: !readOnly, readonly: readOnly, strict: true })
    if (readOnly) return
    db.run(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS job (
        id TEXT PRIMARY KEY, symbol TEXT, source TEXT, started INTEGER, ended INTEGER,
        status TEXT, result TEXT, owner INTEGER
      );
      CREATE TABLE IF NOT EXISTS test (
        id TEXT PRIMARY KEY, job TEXT REFERENCES job, at INTEGER, idea TEXT, expect TEXT,
        variant TEXT, patch TEXT, score REAL, ms INTEGER, result TEXT
      );
      CREATE TABLE IF NOT EXISTS event (
        job TEXT REFERENCES job, at INTEGER, kind TEXT, data TEXT, tokens INTEGER
      );
      CREATE INDEX IF NOT EXISTS events ON event(job);
      CREATE INDEX IF NOT EXISTS audit_removals ON event(kind)
        WHERE kind='integration' AND data->>'$.result.auditProof' IS NOT NULL;
      CREATE INDEX IF NOT EXISTS code_gains ON event(data->>'$.result.codeGain.unit', data->>'$.result.codeGain.symbol')
        WHERE kind='integration' AND data->>'$.result.codeGain' IS NOT NULL;
      CREATE INDEX IF NOT EXISTS held_jobs ON job(symbol) WHERE status='held';
      CREATE INDEX IF NOT EXISTS tried_bodies ON event(data->>'$.triesLog.bytes')
        WHERE kind='import' AND data->>'$.triesLog' IS NOT NULL;
      CREATE INDEX IF NOT EXISTS searches ON event(job) WHERE kind='search';
      CREATE INDEX IF NOT EXISTS tests ON test(job);`)
    for (const table of tables) db.run(`CREATE TABLE IF NOT EXISTS ${table} (
      job TEXT REFERENCES job, at INTEGER, data TEXT)`)
  }

  start(job: Job & { place?: number; places?: number; waiting?: number; commit?: string; origin?: string; from?: string; note?: string }) {
    const id = crypto.randomUUID()
    this.db.transaction(() => {
      this.db.run("INSERT INTO job VALUES (?,?,?,?,NULL,'running',NULL,?)",
        [id, job.symbol, job.source, Date.now(), process.pid])
      this.event(id, "start", job)
    })()
    return id
  }

  recover(alive: (owner: number) => boolean) {
    for (const job of this.db.query<{ id: string; owner: number }, []>(
      "SELECT id,owner FROM job WHERE status='running'").all()) {
      if (!alive(job.owner)) this.end(job.id, "interrupted", { reason: "Engine process ended." })
    }
  }

  accept(id: string, check: object) {
    const search = "origin" in check && check.origin === "search" && "integrated" in check && !!check.integrated
    const repair = "repair" in check && check.repair === true && "integrated" in check && !!check.integrated
    this.db.run("UPDATE job SET result=? WHERE id=?", [JSON.stringify({ check,
      ...(search && { origin: "search" }), ...(repair && { origin: "shared repair" }) }), id])
  }

  end(id: string, status: string, result: object) {
    // A saved check survives both interruption and a failure in write-up.
    const row = this.db.query<{ result: string | null }, [string]>("SELECT result FROM job WHERE id=?").get(id)
    const ended = Date.now()
    this.db.transaction(() => {
      // A crash during Astra must never turn the first reader's answer into a
      // match or let the queue assign this target to another worker.
      const last = this.db.query<{ kind: string; data: string }, [string]>(
        `SELECT kind,CASE WHEN kind='review-pending' THEN data ELSE data->>'$.verdict' END data
         FROM event WHERE job=? AND kind IN ('review-pending','review') ORDER BY rowid DESC LIMIT 1`).get(id)
      if (last?.kind === "review-pending") {
        const pending = JSON.parse(last.data)
        this.event(id, "review", { ...pending, verdict: "held", why: "no second reading", lines: [],
          ms: pending.first.ms, usage: pending.first.usage })
        status = "held"
      } else if (last?.data === "held") status = "held"
      if (status === "held") {
        result = { stoppedBy: "held" }
        if (row) row.result = null
      }
      status = finishHeldReview(this, id, status)
      this.db.run("UPDATE job SET status=?, result=?, ended=? WHERE id=?",
        [status, JSON.stringify({ ...result, ...JSON.parse(row?.result ?? "{}") }), ended, id])
      this.event(id, "closed", { status }, 0, ended)
    // This reads before it writes. Without the lock from the start, a write by
    // the lead or an import in between fails at once and ignores busy_timeout.
    }).immediate()
  }

  event(job: string, kind: string, data: unknown, tokens = 0, at = Date.now()) {
    this.db.run("INSERT INTO event VALUES (?,?,?,?,?)", [job, at, kind, JSON.stringify(data), tokens])
  }

  test(job: string, idea: string, expect: string, patch: string | null, result: Test) {
    const id = "t-" + crypto.randomUUID()
    this.db.run("INSERT INTO test VALUES (?,?,?,?,?,?,?,?,?,?)",
      [id, job, Date.now(), idea, expect, result.id, patch, result.score, result.ms, JSON.stringify(result)])
    this.event(job, "test", { idea, expect, ...result, id, variant: result.id })
    return id
  }

  // Everything another session needs to write this job's library notes.
  // The coding conversation stays out. Cap old tests, never the test IDs kept.
  record(id: string) {
    const events = (kind: string) => this.db.query<{ data: string }, [string, string]>(
      "SELECT data FROM event WHERE job=? AND kind=? ORDER BY rowid").all(id, kind).map(row => JSON.parse(row.data))
    const rows = this.db.query<{ id: string; idea: string; expect: string; variant: string; score: number | null; error: string | null }, [string]>(`
      SELECT id,idea,expect,variant,score,substr(result->>'$.error',1,200) error
      FROM test WHERE job=? ORDER BY rowid DESC LIMIT 120`).all(id).reverse()
    const ideas = new Map<string, { idea: string; expect: string; tests: object[] }>()
    for (const { idea, expect, error, ...test } of rows) {
      const name = JSON.stringify([idea, expect])
      const entry = ideas.get(name) ?? { idea, expect, tests: [] }
      entry.tests.push({ ...test, ...(error && { error }) })
      ideas.set(name, entry)
    }
    const check = events("check").at(-1)
    return {
      initial: events("initial").at(-1)?.score, ideas: [...ideas.values()],
      finish: events("call").filter(call => call.toolName === "finish").slice(-3).map(call => call.args?.reason),
      reviews: events("review").slice(-3).map(({ verdict, why, hint }) => ({ verdict, why, hint })),
      ...(check && { check: { status: check.status, reasons: check.reasons, score_before: check.score_before,
        score_after: check.score_after, patch: check.patch?.slice(0, 12000) } })
    }
  }

  tries({ unit, symbol }: Job) {
    return this.db.query<{ n: number }, [string, string]>(`
      SELECT count(*) n FROM test WHERE job IN (
        SELECT id FROM job j WHERE symbol=? AND
          (SELECT data->>'$.unit' FROM event WHERE job=j.id AND kind='start' LIMIT 1)=?
      )`).get(symbol, unit)!.n
  }

  // An audit resolves the listed disputes only. A new part on a later
  // parent, an interrupted reading or an unanswered part needs a fresh pair.
  settledParts(job: string, parts: readonly { id: string }[]) {
    const rows = this.db.query<{ id: string }, [string]>(`
      SELECT part.value->>'$.id' id FROM (
        SELECT data FROM event WHERE job=? AND kind='review' ORDER BY rowid DESC LIMIT 1
      ) r, json_each(r.data, '$.frameParts') part
      WHERE r.data->>'$.verdict'='held' AND r.data->>'$.second' IS NOT NULL
        AND r.data->>'$.unsupportedParts' IS NULL`).all(job)
    return parts.every(part => rows.some(row => row.id === part.id))
  }

  exactTests(job: string, commit?: string) {
    return this.db.query<{ patch: string }, [string, string | null]>(`
      SELECT patch FROM test WHERE job=? AND score=100 AND length(patch)>0
        AND result->>'$.commit' IS ? AND result->>'$.decided_by' = 'real'
      GROUP BY patch ORDER BY max(rowid) DESC`).all(job, commit ?? null).map(r => r.patch)
  }

  patch(job: string, id: string) {
    return this.db.query<{ patch: string | null }, [string, string]>("SELECT patch FROM test WHERE job=? AND id=?").get(job, id)?.patch
  }

  edits(job: string, id: string) {
    return this.db.query<{ edits: string }, [string, string]>(`SELECT json_object('edits',json_extract(result,'$.edits')) as edits
      FROM test WHERE job=? AND id=? AND score IS NOT NULL AND json_type(result,'$.edits')='array'`).get(job, id)?.edits
  }

  history({ unit, symbol, source, note, retryOf }: Job) {
    const removals = this.db.query(auditHistory).all(unit, symbol)
    const gains = this.db.query(`SELECT e.data->>'$.result.codeGain.before' codeErrorsBefore,
      e.data->>'$.result.codeGain.after' codeErrorsAfter, e.data->>'$.result.revision' revision
      FROM event e JOIN job j ON j.id=e.job
      WHERE e.kind='integration' AND e.data->>'$.result.codeGain' IS NOT NULL
        AND e.data->>'$.result.codeGain.unit'=? AND e.data->>'$.result.codeGain.symbol'=?
        AND j.result->>'$.check.integrated'=e.data->>'$.result.revision'
      ORDER BY e.rowid DESC LIMIT 1`).all(unit, symbol)
    const tests = this.db.query(`SELECT idea, expect, score, test.id FROM test JOIN job ON job.id=test.job
      WHERE symbol=? AND source=? ORDER BY test.rowid DESC LIMIT 40`).all(symbol, source)
    const clues = this.db.query<{ data: string }, [string, string]>(`SELECT data FROM event JOIN job ON job.id=event.job
      WHERE symbol=? AND source=? AND kind='review' AND json_extract(data,'$.verdict')='nudge'
      ORDER BY event.rowid DESC LIMIT 5`).all(symbol, source)
    const retry = retryOf && this.db.query<{ patch: string }, [string, string]>(
      "SELECT result->>'$.check.patch' patch FROM job WHERE id=? AND symbol=?").get(retryOf, symbol)
    return [...(note ? [{ leadNote: note }] : []), ...(retry ? [{ unappliedPatch: retry.patch }] : []),
      ...removals, ...gains, ...tests, ...clues.map(row => ({ clue: JSON.parse(row.data) }))]
  }

  earlier({ symbol, unit }: Job) {
    return this.db.query<{ score: number; patch: string }, [string, string]>(`
      SELECT json_extract(result,'$.check.score_after') score, json_extract(result,'$.check.patch') patch
      FROM job j JOIN event e ON e.job=j.id AND e.kind='start'
      WHERE j.symbol=? AND json_extract(e.data,'$.unit')=? AND j.ended IS NOT NULL
        AND json_extract(result,'$.check.status')='passed' AND score < 100 AND length(patch)>0
        AND result->>'$.check.integrated' IS NULL
      ORDER BY score DESC,j.ended DESC LIMIT 1`).get(symbol, unit)
  }

  previousSearch({ symbol, unit, source }: Job, file: string) {
    return this.db.query<{ job: string; text: string; reason: string; patch: string | null; score: number | null },
      [string, string, string, string]>(`
      SELECT job,data->>'$.text' text,data->>'$.reason' reason,data->>'$.patch' patch,data->>'$.score' score
      FROM event e JOIN job j ON j.id=e.job
      WHERE e.kind='search' AND j.symbol=? AND j.source=? AND data->>'$.unit'=? AND data->>'$.file'=?
        AND data->>'$.status'!='error' AND coalesce(data->>'$.reasons[0]','') NOT LIKE 'unshare:%'
        AND data->>'$.text' IS NOT NULL ORDER BY e.rowid DESC LIMIT 1`).get(symbol, source, unit, file)
  }

  searchCount() {
    return this.db.query<{ n: number }, []>(`SELECT count(*) n FROM job
      WHERE result->>'$.origin'='search' AND result->>'$.check.integrated' IS NOT NULL`).get()!.n
  }

  save(job: string, table: Entry, data: object) {
    const refuse = (reason: string) => ({ status: "refused", reason, id: null, fix: null, current: null })
    if (table === "lesson" && "test_ids" in data && Array.isArray(data.test_ids) &&
      data.test_ids.some(id => this.patch(job, id) === undefined)) return refuse("Use test IDs from this job.")
    if (table === "follow_up" && this.db.query("SELECT 1 FROM follow_up WHERE job=? LIMIT 1 OFFSET 9").get(job))
      return refuse("This job already has ten follow-ups.")
    const row = this.db.run(`INSERT INTO ${table} VALUES (?,?,?)`, [job, Date.now(), JSON.stringify(data)])
    const id = `${table}-${row.lastInsertRowid}`
    this.event(job, "saved", { id, data })
    return { status: "applied", id, reason: null, fix: null, current: null }
  }

  library(query: string) {
    return tables.flatMap(table => {
      // Facts are append-only. Select the latest version *before* filtering by text.
      const latest = table === "fact" ? `AND json_extract(data,'$.op')='write' AND e.rowid IN
        (SELECT max(rowid) FROM fact GROUP BY json_extract(data,'$.subject'), json_extract(data,'$.type'))` : ""
      const rows = this.db.query<{ id: number; symbol: string; data: string }, [string]>(
        `SELECT e.rowid AS id, symbol, data FROM ${table} e JOIN job j ON e.job=j.id
        WHERE instr(lower(symbol || ' ' || source || ' ' || data),lower(?))>0 ${latest}
        ORDER BY e.rowid DESC LIMIT 10`).all(query)
      return rows.map(row => ({ id: `${table}-${row.id}`, symbol: row.symbol, ...JSON.parse(row.data), origin: "made in this run" }))
    })
  }

  usage(id: string): Tokens {
    const rows = this.db.query<{ usage: string }, [string]>(`SELECT json_extract(data,'$.usage') AS usage
      FROM event WHERE job=? AND (kind IN ('review','review-unreadable') OR (kind='message' AND json_extract(data,'$.role')='assistant'))`).all(id)
    const total = { new_input: 0, cached_input: 0, output: 0 }
    for (const row of rows) {
      if (!row.usage) continue
      const next = tokens(JSON.parse(row.usage))
      total.new_input += next.new_input
      total.cached_input += next.cached_input
      total.output += next.output
    }
    return total
  }

  export(id: string) {
    const row = this.db.query<Row & { result: string | null }, [string]>("SELECT * FROM job WHERE id=?").get(id)
    if (!row) return undefined
    const entries = this.db.query<Event, [string]>("SELECT * FROM event WHERE job=? ORDER BY rowid").all(id)
    const events = (kind: string) => entries.filter(e => e.kind === kind).map(e => ({ ...JSON.parse(e.data), at: e.at }))
    const tests = this.db.query<{
      id: string; at: number; idea: string; expect: string; variant: string; patch: string | null; result: string
    }, [string]>("SELECT * FROM test WHERE job=? ORDER BY rowid").all(id).map(({ result, ...test }) => {
      const parsed = JSON.parse(result)
      return { ...parsed, ...test, error_kind: errorKind(parsed) }
    })
    const ideas = new Map<string, { idea: string; expect: string; at: number; test_ids: string[] }>()
    for (const t of tests) {
      const key = JSON.stringify([t.idea, t.expect])
      const idea = ideas.get(key) ?? { idea: t.idea, expect: t.expect, at: t.at, test_ids: new Array<string>() }
      idea.test_ids.push(t.id)
      ideas.set(key, idea)
    }
    const result = JSON.parse(row.result ?? "null")
    return {
      job: { ...events("start")[0], ...(result?.origin && { origin: result.origin }), id, source: row.source, symbol: row.symbol, status: row.status,
        started: row.started, ended: row.ended, ms: (row.ended ?? Date.now()) - row.started,
        model: events("model")[0], reviewer: events("reviewer")[0] },
      tokens: this.usage(id), result, ideas: [...ideas.values()], tests, checks: events("check"),
      facts: events("facts"), reviews: events("review"), settlements: events("settled"), clues: events("review").filter(r => r.verdict === "nudge"),
      reviewRetryRequests: events("held-review-queued"), reviewRetryResults: events("held-review-ended"),
      unreadableReviews: events("review-unreadable"),
      integrations: events("integration"), versions: events("version"), imports: events("import"), searches: events("search"),
      lessons: events("saved").filter(s => s.id.startsWith("lesson-")).map(s => ({ at: s.at, id: s.id, ...s.data })),
      messages: events("message"), calls: events("call"), answers: events("answer")
    }
  }

  status() {
    return this.db.query<{ id: string }, []>(`SELECT id,symbol,source,status,result->>'$.origin' origin,${reviewClass} class,${gained} gained,${lost} lost,datetime(started/1000,'unixepoch') as started_utc,
      round((coalesce(ended,unixepoch('subsec')*1000)-started)/1000.0,2) as seconds FROM job
      WHERE ended IS NULL OR rowid IN (SELECT rowid FROM job ORDER BY rowid DESC LIMIT 50)
      ORDER BY ended IS NULL DESC,rowid DESC`).all().map(row => ({ ...row, ...this.usage(row.id) }))
  }

  show(id: string) {
    const job = this.db.query<Row, [string]>("SELECT * FROM job WHERE id=?").get(id)
    if (!job) return undefined
    const lines = [`${id}  ${job.symbol}  ${job.source}  ${job.status}`, new Date(job.started).toISOString()]
    let idea = "", expected = ""
    const time = (at: number) => ((at - job.started) / 1000).toFixed(2).padStart(8) + "s"
    for (const row of this.db.query<Event, [string]>("SELECT * FROM event WHERE job=? ORDER BY rowid").all(id)) {
      const data = JSON.parse(row.data)
      const log = (text: string) => lines.push(`${time(row.at)}  ${text}`)
      switch (row.kind) {
        case "search": log(`Search  ${data.status}  ${data.ms}ms  ${data.solved ? "integrated" : data.reason ?? ""}`); break
        case "test":
          if (data.idea !== idea || data.expect !== expected) {
            idea = data.idea
            expected = data.expect
            log(`Idea  ${idea}  Expected  ${expected}`)
          }
          log(`  ${data.variant}  ${data.verdict ?? (data.score == null ? (errorKind(data) ?? "gc") + " failed" : data.score + "%")}  ${data.decided_by ?? ""}  ${data.ms}ms  ${data.id}`)
          break
        case "saved":
          log(`Library  ${data.id}  ${data.data.observation ?? JSON.stringify(data.data)}`)
          if (data.data.reusable_when) log(`  Reuse when  ${data.data.reusable_when}`)
          break
        case "check":
          log(`Check  ${data.status}  ${data.score_before}% → ${data.score_after == null ? "build failed" : data.score_after + "%"}  ${data.reasons.join(" ")}`)
          break
        case "review":
          log(`Review  ${data.verdict}  ${data.ms}ms  ${data.why}  ${data.lines.join(" ")}`)
          if (data.class) log([data.class, data.evidence, data.hint].filter(Boolean).join("  "))
          break
        case "call": log(`→ ${data.toolName} ${data.args?.reason ?? data.args?.test_id ?? ""}`); break
        case "answer": {
          const detail = data.text.startsWith("{") && !data.error
            ? (data.name === "finish" ? JSON.parse(data.text).message ?? "" : "")
            : data.text.slice(0, 140).replaceAll("\n", " ")
          log(`← ${data.name}  ${data.ms}ms  ${detail}`)
          break
        }
        case "message": {
          if (data.role !== "assistant") break
          const blocks: { type: string; text: string }[] = data.content
          const speech = blocks.filter(b => b.type === "text").map(b => b.text).join(" ")
          log(`Model  ${formatTokens(tokens(data.usage))}  ${speech.slice(0, 180)}`)
          break
        }
        case "system": case "start": break
        case "write-up": log(`Write-up  ${data}`); break
        case "closed": log(`Closed  ${data.status}`); break
        default: log(`${row.kind}  ${row.data.slice(0, 300)}`)
      }
    }
    lines.push(`${time(job.ended ?? Date.now())}  Total  ${formatTokens(this.usage(id))}`)
    return lines.join("\n")
  }
}
