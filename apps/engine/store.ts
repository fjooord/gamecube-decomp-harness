import { Database } from "bun:sqlite"
import { Context, Effect, Layer } from "effect"
import type { Job } from "./queue"

type Entry = "lesson" | "fact" | "link" | "follow_up"
type Test = { id: string; score: number | null; ms: number; error: string | null }
type Row = Job & { id: string; status: string; started: number; ended: number | null }
type Event = { at: number; kind: string; data: string; tokens: number }
const tables: Entry[] = ["lesson", "fact", "link", "follow_up"]

// A single Bun connection serializes the short writes from all Pi sessions.
export class Store extends Context.Service<Store, Journal>()("engine/Store") {
  static layer = (path: string) => Layer.effect(this, Effect.acquireRelease(
    Effect.try(() => new Journal(path)), journal => Effect.sync(() => journal.db.close())
  ))
}

export class Journal {
  readonly db: Database

  constructor(path: string) {
    const db = this.db = new Database(path, { create: true, strict: true })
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
      CREATE INDEX IF NOT EXISTS tests ON test(job);`)
    for (const table of tables) db.run(`CREATE TABLE IF NOT EXISTS ${table} (
      job TEXT REFERENCES job, at INTEGER, data TEXT)`)
  }

  start(job: Job) {
    const id = crypto.randomUUID()
    this.db.run("INSERT INTO job VALUES (?,?,?,?,NULL,'running',NULL,?)",
      [id, job.symbol, job.source, Date.now(), process.pid])
    this.event(id, "start", job)
    return id
  }

  recover(alive: (owner: number) => boolean) {
    for (const job of this.db.query<{ id: string; owner: number }, []>(
      "SELECT id,owner FROM job WHERE status='running'").all()) {
      if (!alive(job.owner)) this.end(job.id, "interrupted", { reason: "Engine process ended." })
    }
  }

  end(id: string, status: string, result: unknown) {
    this.db.run("UPDATE job SET status=?, result=?, ended=? WHERE id=?",
      [status, JSON.stringify(result), Date.now(), id])
    this.event(id, "closed", { status })
  }

  event(job: string, kind: string, data: unknown, tokens = 0) {
    this.db.run("INSERT INTO event VALUES (?,?,?,?,?)", [job, Date.now(), kind, JSON.stringify(data), tokens])
  }

  test(job: string, idea: string, expect: string, patch: string, result: Test) {
    const id = "t-" + crypto.randomUUID()
    this.db.run("INSERT INTO test VALUES (?,?,?,?,?,?,?,?,?,?)",
      [id, job, Date.now(), idea, expect, result.id, patch, result.score, result.ms, JSON.stringify(result)])
    this.event(job, "test", { idea, expect, ...result, id, variant: result.id })
    return id
  }

  patch(job: string, id: string) {
    return this.db.query<{ patch: string }, [string, string]>("SELECT patch FROM test WHERE job=? AND id=?").get(job, id)?.patch
  }

  history({ symbol, source }: Job) {
    return this.db.query(`SELECT idea, expect, score, test.id FROM test JOIN job ON job.id=test.job
      WHERE symbol=? AND source=? ORDER BY test.rowid DESC LIMIT 40`).all(symbol, source)
  }

  save(job: string, table: Entry, data: object) {
    const refuse = (reason: string) => ({ status: "refused", reason, id: null, fix: null, current: null })
    if (table === "lesson" && "test_ids" in data && Array.isArray(data.test_ids) &&
      data.test_ids.some(id => !this.patch(job, id))) return refuse("Use test IDs from this job.")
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
      return rows.map(row => ({ id: `${table}-${row.id}`, symbol: row.symbol, ...JSON.parse(row.data) }))
    })
  }

  status() {
    return this.db.query(`SELECT id,symbol,source,status,datetime(started/1000,'unixepoch') as started_utc,
      round((coalesce(ended,unixepoch('subsec')*1000)-started)/1000.0,2) as seconds FROM job
      WHERE ended IS NULL OR rowid IN (SELECT rowid FROM job ORDER BY rowid DESC LIMIT 50)
      ORDER BY ended IS NULL DESC,rowid DESC`).all()
  }

  show(id: string) {
    const job = this.db.query<Row, [string]>("SELECT * FROM job WHERE id=?").get(id)
    if (!job) return undefined
    const lines = [`${id}  ${job.symbol}  ${job.source}  ${job.status}`, new Date(job.started).toISOString()]
    let tokens = 0, idea = "", expected = ""
    const time = (at: number) => ((at - job.started) / 1000).toFixed(2).padStart(8) + "s"
    for (const row of this.db.query<Event, [string]>("SELECT * FROM event WHERE job=? ORDER BY rowid").all(id)) {
      const data = JSON.parse(row.data)
      const log = (text: string) => lines.push(`${time(row.at)}  ${text}`)
      tokens += row.tokens
      switch (row.kind) {
        case "test":
          if (data.idea !== idea || data.expect !== expected) {
            idea = data.idea
            expected = data.expect
            log(`Idea  ${idea}  Expected  ${expected}`)
          }
          log(`  ${data.variant}  ${data.score == null ? "build failed" : data.score + "%"}  ${data.decided_by ?? ""}  ${data.ms}ms  ${data.id}`)
          break
        case "saved":
          log(`Library  ${data.id}  ${data.data.observation ?? JSON.stringify(data.data)}`)
          if (data.data.reusable_when) log(`  Reuse when  ${data.data.reusable_when}`)
          break
        case "check":
          log(`Check  ${data.status}  ${data.score_before}% → ${data.score_after == null ? "build failed" : data.score_after + "%"}  ${data.reasons.join(" ")}`)
          break
        case "call": log(`→ ${data.toolName} ${data.args?.reason ?? data.args?.test_id ?? ""}`); break
        case "answer": {
          const detail = data.text.startsWith("{") && !data.error ? "" : data.text.slice(0, 140).replaceAll("\n", " ")
          log(`← ${data.name}  ${data.ms}ms  ${detail}`)
          break
        }
        case "message": {
          if (data.role !== "assistant") break
          const blocks: { type: string; text: string }[] = data.content
          const speech = blocks.filter(b => b.type === "text").map(b => b.text).join(" ")
          log(`Model  ${row.tokens} tokens  ${speech.slice(0, 180)}`)
          break
        }
        case "system": case "start": break
        case "write-up": log(`Write-up  ${data}`); break
        case "closed": log(`Closed  ${data.status}`); break
        default: log(`${row.kind}  ${row.data.slice(0, 300)}`)
      }
    }
    lines.push(`${time(job.ended ?? Date.now())}  Total  ${tokens} tokens`)
    return lines.join("\n")
  }
}
