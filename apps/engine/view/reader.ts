import type { Database } from "bun:sqlite"

type Reading = { model: string; verdict: string; grade: string; why: string; hint: string }
function reading(value: Record<string, unknown>): Reading {
  const field = (key: string) => typeof value[key] === "string" ? value[key] : ""
  return { model: field("model"), verdict: field("verdict"), grade: field("class"), why: field("why"), hint: field("hint") }
}

export type Item = {
  id: string
  unit: string
  symbol: string
  source: string
  model?: string
  thinking?: string
  note?: string
  importFile?: string
  repairOf?: string
  recheckOf?: string
  searchSolved?: boolean
  commit?: string
  integration?: { seq: number; reason?: string }
  wait?: "box" | "gateway"
  started: number
  ended: number | null
  place: number
  last: number
  lastCall: number | null
  lastTest: number | null
  replies: number
  maxReplies: number
  gapMs: number
  step: string
  idea: string
  tests: number
  initial: number | null
  perfectTests: number
  best: number | null
  final: number | null
  status: string
  reason: string
  verdict: string
  heldReason?: string
  judgeClass?: "supported" | "plausible" | "uncertain" | "trick"
  reviewBy?: "rule" | "audit"
  readings?: { first: Reading; second?: Reading }
  audit?: { accepted: boolean; reason: string; from?: string }
  fakeReason?: string
  hint?: string
  exact: boolean
  savedNatural: boolean
  afterRun: boolean
  revision: number
}
export type Entry = { seq: number; at: number; kind: string; data: string }
type Usage = { at: number; input: number; cached: number; output: number }
type Target = { effort?: string | null; model?: string | null; id: number; unit: string; symbol: string; note: string | null; state: string; job: string | null; importFile: string | null }
type Batch = { origin: string; total: number; waiting: number; active: number; done: number; obsolete: number; removed: number }

// A worker can fix a nudge and try again. Replace the whole decision together,
// keeping quoted lines and patches in the job's private event stream.
function applyReview(row: Item, decision: {
  verdict: string; class?: Item["judgeClass"] | null; by?: string; why?: string; hint?: string | null
}) {
  row.verdict = decision.verdict
  if (decision.verdict === "held" && decision.why) row.heldReason = decision.why
  else delete row.heldReason
  if (decision.class) row.judgeClass = decision.class
  else delete row.judgeClass
  if (decision.hint) row.hint = decision.hint
  else delete row.hint
  if (decision.by === "rule" || decision.by === "audit") row.reviewBy = decision.by
  else delete row.reviewBy
  if (decision.class === "trick" && decision.why) row.fakeReason = decision.why
  else delete row.fakeReason
}

// switchGame uses the import queue to recheck a changed patch. Its source
// is the rejected job, not a file. Resolve the actual decision, not an ID pattern.
function importOrigin(rows: ReadonlyMap<string, Item>, source: string): { importFile?: string; recheckOf?: string } {
  return rows.get(source)?.integration?.reason === "review changed patch"
    ? { recheckOf: source } : { importFile: source || "Unknown file" }
}

// The lead can change capacity and add or remove work without any worker
// events. Read bounded slices in one snapshot, even on an empty poll.
function readLead(db: Database, rows: ReadonlyMap<string, Item>) {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='lead_target'").get()) return
  return db.transaction(() => {
    const limit = db.query("SELECT 1 FROM pragma_table_info('lead_settings') WHERE name='per_file'").get()
    const settings = db.query<{ workers: number; waiting: number; perFile?: number }, []>(`SELECT workers,
      ${limit ? "per_file AS perFile," : ""}
      (SELECT count(*) FROM lead_target WHERE state='waiting') waiting FROM lead_settings`).get()
    if (!settings) return
    // Older queues predate imports. Never send the patch in the imported column.
    const hasImports = db.query("SELECT 1 FROM pragma_table_info('lead_target') WHERE name='imported'").get()
    const batches = hasImports ? db.query<Batch, []>(`SELECT imported->>'$.from' AS origin, count(*) total,
      sum(state='waiting') waiting, sum(state='active') active, sum(state='done') done,
      sum(state='obsolete') obsolete, sum(state='removed') removed
      FROM lead_target WHERE imported IS NOT NULL GROUP BY origin ORDER BY min(id)`).all()
      .map(({ origin, ...counts }) => ({ ...counts, ...importOrigin(rows, origin) })) : []
    const waitingImports = batches.reduce((n, b) => n + (b.importFile ? b.waiting : 0), 0)
    const file = hasImports ? "json_extract(imported,'$.from')" : "NULL"
    const effort = db.query("SELECT 1 FROM pragma_table_info('lead_settings') WHERE name='thinking'").get()
      ? "CASE WHEN imported IS NULL AND state='waiting' THEN coalesce(effort,(SELECT thinking FROM lead_settings),'high') ELSE effort END effort," : ""
    const model = db.query("SELECT 1 FROM pragma_table_info('lead_target') WHERE name='model'").get() ? "model," : ""
    const columns = `SELECT id,unit,symbol,note,state,job,${model}${effort}${file} importFile FROM lead_target`
    const targets = (order: string) => db.query<Target, []>(columns + order).all()
      .map(({ importFile, ...t }) => ({ ...t, ...(importFile && importOrigin(rows, importFile)) }))
    return {
      ...settings, waitingImports, batches,
      latest: targets(" ORDER BY id DESC LIMIT 20"),
      queued: targets(" WHERE state='waiting' ORDER BY id LIMIT 20")
    }
  })()
}

export function outcome(row: Item) {
  if (row.status === "held") return "Held"
  if (row.status === "withdrawn") return "Withdrawn"
  if (row.status === "failed" || row.status === "interrupted") return "Failed"
  if (row.status === "clue" || (row.final === 100 && row.verdict === "nudge")) return "Clue"
  if (row.status !== "passed") return "Nothing"
  if (row.final !== 100) return "Better"
  return row.verdict === "natural" ? "Natural" : row.verdict === "unsure" ? "Needs review" : "Unreviewed"
}

// The event log is append-only. Retain one summary per job and small usage samples,
// never the patches, transcripts or test payloads. Detail reads use the job index.
export class Reader {
  private cursor = 0
  private last = 0
  private rows = new Map<string, Item>()
  private usage: Usage[] = []
  private active = new Set<number>()
  private places = 0
  private waiting: number | null = null
  private gate = false
  private recorded = 0
  private correction?: { at: number; through: number; nudges: number; unsure: number; withdrawn?: number; generation?: number }
  private inferred = false
  private replay: boolean
  private generation = 0
  workerPrompt: string | undefined
  reviewerPrompt: string | undefined
  instance = crypto.randomUUID()
  constructor(
    private db: Database,
    private snapshot = false
  ) {
    this.replay = !!db.query("SELECT 1 FROM sqlite_master WHERE name='replay'").get()
  }

  // Restoring an earlier backup can keep the first job but remove or replace
  // the event we last sent. Check its job and timestamp before reading deltas.
  resume(db: Database) {
    if (this.cursor) {
      const tail = db.query<{ job: string }, [number, number]>(
        "SELECT job FROM event WHERE rowid=? AND at=?").get(this.cursor, this.last)
      if (!tail || this.rows.get(tail.job)?.revision !== this.cursor) return false
    }
    this.db = db
    return true
  }

  private refresh() {
    const query = this.db.query<Entry & { job: string }, [number]>(`
      SELECT rowid seq,job,at,kind,CASE WHEN kind IN ('start','model','reviewer','message','test','check','review','review-pending','held-review-ended','settled','call','answer','closed','initial','retry','review-retry','review-unreadable','integration','version','search','switch')
        THEN data ELSE 'null' END data FROM event WHERE rowid>? ORDER BY rowid LIMIT 500`)
    for (;;) {
      const batch = query.all(this.cursor)
      for (const entry of batch) {
        this.apply(entry)
        this.cursor = entry.seq
        this.last = entry.at
      }
      if (batch.length < 500) break
    }
  }

  private apply({ job, at, kind, data, seq }: Entry & { job: string }) {
    const d = JSON.parse(data)
    if (kind === "switch") {
      // A switch replaces the entire build series, reusing sequence numbers.
      this.instance = crypto.randomUUID()
      this.correction = { at, through: 1, nudges: 0, unsure: 0, ...(d?.previous && { generation: seq }) }
    }
    if (kind === "start") {
      if (d.afterRun === true) this.recorded++
      // A worker checks a shared edit under a separate job but keeps its
      // reservation. A standalone import still occupies its own slot.
      const repairOf = d.origin === "shared repair" && d.from
      let place = d.place ?? 1
      if (repairOf) {
        place = this.rows.get(repairOf)?.place ?? place
      } else {
        while (this.active.has(place)) place++
        this.active.add(place)
        this.inferred ||= !d.place
        this.places = Math.max(this.places, d.places ?? place, place)
        this.waiting = d.waiting ?? null
      }
      this.rows.set(job, {
        id: job,
        unit: d.unit,
        symbol: d.symbol,
        source: d.source,
        ...(d.note && { note: d.note }),
        ...(d.origin === "import" && importOrigin(this.rows, d.from)),
        ...(repairOf && { repairOf }),
        ...(d.commit && { commit: d.commit }),
        started: at,
        ended: null,
        place,
        last: at,
        lastCall: null,
        lastTest: null,
        replies: 0,
        maxReplies: 0,
        gapMs: 0,
        step: "Looking",
        idea: "",
        tests: 0,
        initial: null,
        perfectTests: 0,
        best: null,
        final: null,
        status: "running",
        reason: "",
        verdict: "",
        exact: false,
        savedNatural: false,
        afterRun: d.afterRun === true,
        revision: seq
      })
    }
    const row = this.rows.get(job)
    if (!row) return
    row.last = at
    row.revision = seq
    if (kind === "model" && typeof d?.model === "string") {
      row.model = d.model
      if (typeof d.thinking === "string") row.thinking = d.thinking
    }
    if (kind === "reviewer" || kind === "review") this.gate = true
    if (kind === "reviewer" && typeof d?.prompt === "string") this.reviewerPrompt = d.prompt
    if (kind === "message" && d.role === "system" && typeof d.content === "string") this.workerPrompt = d.content
    if (((kind === "message" && d.role === "assistant") || kind === "review" || kind === "review-unreadable") && d.usage) {
      const u = d.usage
      this.usage.push({ at, input: u.input + (u.cacheWrite ?? 0), cached: u.cacheRead ?? 0, output: u.output })
    }
    // Messages can continue for minutes with no tool activity. Count only
    // assistant replies that did not themselves ask for a tool.
    if (kind === "message" && d.role === "assistant" &&
        !d.content?.some?.((part: { type: string }) => part.type === "toolCall")) {
      row.replies++
      if (row.replies > row.maxReplies) {
        row.maxReplies = row.replies
        row.gapMs = at - (row.lastCall ?? row.started)
      }
    }
    if (kind === "call") {
      row.lastCall = at
      row.replies = 0
    }
    if (kind === "initial") row.initial = d.score
    if (row.wait && (kind === "container" || kind === "initial" || kind === "closed" || kind === "review" ||
        kind === "review-unreadable" || kind === "answer" || kind === "call" || kind === "write-up" ||
        (kind === "message" && d.role === "assistant"))) {
      delete row.wait
      row.reason = ""
      row.step = kind === "review-unreadable" ? "Code review" : "Looking"
    }
    if (kind === "sandbox-wait") {
      row.wait = "box"
      row.step = "Waiting for box"
    }
    if (kind === "retry" || kind === "review-retry") {
      row.wait = "gateway"
      row.reason = String(d.reason ?? d.error ?? "")
    }
    if (kind === "retry") row.step = "Model retry " + d.attempt
    if (kind === "review-retry") row.step = "Review retry " + d.attempt
    if (kind === "message" && d.role === "user" && row.initial === null) {
      const first = d.content?.[0]?.text?.match(/^First diff: (.+)$/m)
      if (first) {
        try {
          row.initial = JSON.parse(first[1]).score ?? null
        } catch {
          /* old prompt */
        }
      }
    }
    if (kind === "call" && row.step !== "Write-up") {
      row.step = d.toolName === "finish" ? "Final check" : ["test_variants", "test_accessor"].includes(d.toolName) ? "Testing" : "Looking"
      if (d.args?.idea) row.idea = d.args.idea
    }
    if (kind === "test") {
      row.lastTest = at
      row.tests++
      if (d.score === 100) row.perfectTests++
      row.idea = d.idea
      if (d.score != null) row.best = Math.max(row.best ?? 0, d.score)
    }
    if (kind === "check" && d.status === "passed" && d.score_after === 100) {
      row.exact = true
      if (this.gate) row.step = "Code review"
    }
    // The saved check has only the combined verdict. Read the two answers
    // from the review event and keep them through close and audit settlement.
    if (kind === "review-pending" || kind === "review") {
      if (d.first) row.readings = { first: reading(d.first), ...(d.second && { second: reading(d.second) }) }
      else if (d.by !== "audit" && !d.correction) delete row.readings
      if (kind === "review-pending") {
        applyReview(row, { verdict: "pending" })
        row.step = "Second judge checking"
        return
      }
      if (d.by === "audit") {
        row.audit = { accepted: d.verdict === "natural", reason: d.why, ...(d.settledJob && { from: d.settledJob }) }
      }
      applyReview(row, d)
      row.step = row.commit && d.verdict === "natural" ? "Shared build" : "Final check"
      if (d.correction && this.correction) {
        if (d.verdict !== "natural") {
          delete row.integration
          delete row.searchSolved
        }
        if (d.withdrawn) {
          this.correction.withdrawn = (this.correction.withdrawn ?? 0) + 1
          row.status = "withdrawn"
          // Retain the compiler check as history, not as a saved result.
          row.final = null
        } else if (d.verdict === "nudge" && row.status !== "withdrawn") {
          this.correction.nudges++
          row.status = "clue"
        }
        if (d.verdict === "unsure") this.correction.unsure++
        row.savedNatural = d.verdict === "natural" && row.final === 100 && !!d.patch
        row.reason = d.why
      }
    }
    if (kind === "held-review-ended" && d.resolved && row.status === "held") {
      // Only the new job owns the match. Preserve the first reading as history.
      row.status = "retried"
      row.reason = "Integrated after fresh review in job " + d.job
      applyReview(row, { verdict: "retried" })
    }
    if (kind === "settled") {
      row.audit = { accepted: d.decision === "accept", reason: d.reason }
      row.status = d.status
      row.reason = d.reason
      row.verdict = d.decision === "accept" ? "settled" : "nudge"
    }
    if (kind === "integration") {
      // Only rebuilt jobs have already closed when this event arrives.
      if (this.correction && row.ended !== null) this.correction.through = d.seq
      const reason = d.result.detail ?? d.result.reason
      row.integration = { seq: d.seq, ...(reason && { reason }) }
      if (d.result.auditProof) {
        row.initial = d.result.auditProof.before
        row.final = d.result.auditProof.after
      }
      if (d.audit && d.result.reason) {
        row.status = "rejected"
        row.reason = reason
        delete row.searchSolved
      }
      row.step = d.result.reason ? "Build refused" : "Integrated"
    }
    if (kind === "version") row.commit = d.commit
    if (kind === "search") {
      row.step = d.solved ? "Search solved" : "Looking"
      if (d.solved && row.integration && !row.integration.reason) row.searchSolved = true
    }
    if (kind === "answer" && d.name === "finish") {
      const check = this.result(job)?.check
      if (check?.status === "passed") row.final = check.score_after
      if (!row.integration) row.step = "Looking"
    }
    if (kind === "write-up") row.step = "Write-up"
    if (kind === "write-up-error") row.step = "Write-up failed"
    if (kind === "closed") {
      const record = this.result(job)
      if (record?.origin === "search" || record?.check?.origin === "search" && record.check.integrated)
        row.searchSolved = true
      row.status = d.status
      row.ended = at
      row.final = record?.check?.status === "passed" ? record.check.score_after : null
      row.savedNatural = row.final === 100 && record?.check?.review?.verdict === "natural" && !!record.check.patch
      if (record?.check?.review && record.check.review.verdict !== row.verdict) {
        delete row.readings
        applyReview(row, record.check.review)
      }
      this.gate ||= !!row.verdict
      row.reason = String(
        record?.error ??
          record?.reason ??
          ([record?.stoppedBy, ...(record?.check?.reasons ?? [])].filter(Boolean).join(" · ") || d.status)
      ).split("\n")[0] ?? ""
      if (record?.check?.takeout && record.check.integrated) {
        const scores = record.check.falls.map((f: { function: string; from: number; to: number }) =>
          `${f.function} ${f.from}% → ${f.to}%`)
        row.reason = ["taken out by the audit", ...scores, record.check.takeout.reason].join(" · ")
        row.savedNatural = false
      }
      if (row.step === "Write-up failed") row.reason += " · Write-up failed"
      if (!row.repairOf) this.active.delete(row.place)
    }
  }

  private result(id: string) {
    const row = this.db.query<{ result: string | null }, [string]>("SELECT result FROM job WHERE id=?").get(id)
    return JSON.parse(row?.result ?? "null")
  }

  read(after = 0, id = "", range = "all", midnight = 0) {
    // A replay can advance or rewind while a large batch is being read. The
    // worker rows and the cutoff for the build chart must share one clock.
    if (this.replay) return this.db.transaction(() => this.readAtClock(after, id, range, midnight))()
    return this.readAtClock(after, id, range, midnight)
  }

  private readAtClock(after: number, id: string, range: string, midnight: number) {
    const replay = this.replay
      ? this.db
          .query<{ clock: number; finished: number; generation: number }, []>(
            "SELECT clock,finished,generation FROM replay"
          )
          .get()
      : null
    if (replay && this.generation !== replay.generation) {
      this.generation = replay.generation
      this.instance = crypto.randomUUID()
      this.rows.clear()
      this.usage = []
      this.active.clear()
      this.gate = this.inferred = false
      this.recorded = 0
      this.workerPrompt = this.reviewerPrompt = undefined
      delete this.correction
      this.waiting = null
      this.cursor = this.places = this.last = after = 0
    }
    const instance = this.instance
    this.refresh()
    if (this.instance !== instance) after = 0
    const lead = !this.snapshot && !this.replay ? readLead(this.db, this.rows) : undefined
    const now = replay?.clock ?? (this.snapshot && this.last ? this.last : Date.now())
    const first = this.rows.values().next().value?.started ?? now
    const since =
      range === "today" ? midnight : range === "hour" ? now - 3600000 : range === "day" ? now - 86400000 : 0
    const tokens = { input: 0, cached: 0, output: 0 }
    for (const u of this.usage)
      if (u.at >= since) {
        tokens.input += u.input
        tokens.cached += u.cached
        tokens.output += u.output
      }
    const row = this.rows.get(id)
    const events =
      id && row && row.revision > after
        ? this.db
            .query<Entry, [string, number, number]>(
              "SELECT rowid seq,at,kind,data FROM event WHERE job=? AND rowid>? AND rowid<=? ORDER BY rowid"
            )
            .all(id, after, this.cursor)
        : []
    const tries = row
      ? [...this.rows.values()].filter((r) => r.id !== id && r.unit === row.unit && r.symbol === row.symbol)
      : []
    return {
      now,
      last: this.last,
      since,
      first,
      tokens,
      tries,
      snapshot: this.snapshot,
      finished: !!replay?.finished,
      replay: !!replay,
      instance: this.instance,
      cursor: this.cursor,
      // A trace or an incremental response can omit other running jobs.
      activeCount: this.active.size,
      places: this.places,
      ...(this.correction && { correction: { ...this.correction } }),
      ...(lead && { lead }),
      waiting: lead?.waiting ?? this.waiting,
      inferred: this.inferred,
      gate: this.gate || this.recorded > 0,
      afterRun: row ? row.afterRun : this.recorded > 0 && this.recorded === this.rows.size,
      recorded: this.recorded,
      rows: id ? (row ? [row] : []) : [...this.rows.values()].filter((r) => r.revision > after),
      events,
      result: events.length ? this.result(id) : undefined
    }
  }
}
export type Snapshot = ReturnType<Reader["read"]> & ReturnType<typeof import("../measure/history").readBuilds> & {
  buildIssues?: import("./history").BuildIssue[]
  judgePending?: boolean
  repairGains?: number
  prompts?: string[]
  library?: Record<string, unknown>[]
}
