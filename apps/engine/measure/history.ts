import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { Schema } from "effect"

const change = Schema.Struct({
  unit: Schema.String, symbol: Schema.String, before: Schema.Number, after: Schema.Number
})
export const report = Schema.Struct({
  exact: Schema.Number, total: Schema.Number, matchedBytes: Schema.Number, codeBytes: Schema.Number,
  targets: Schema.optionalKey(Schema.Number),
  repair: Schema.optionalKey(Schema.Boolean),
  auditProof: Schema.optionalKey(Schema.Struct({
    parent: Schema.String, before: Schema.Number, after: Schema.Number,
    falls: Schema.Array(Schema.Struct({ unit: Schema.String, function: Schema.String, change: Schema.Literal("frame"),
      from: Schema.Number, to: Schema.Number, approved: Schema.Literal(true), bytes: Schema.Number }))
  })),
  codeGain: Schema.optionalKey(Schema.Struct({
    unit: Schema.String, symbol: Schema.String, bytes: Schema.Int, parent: Schema.String, before: Schema.Number, after: Schema.Number
  })),
  codeRight: Schema.optionalKey(Schema.Struct({
    unit: Schema.String, symbol: Schema.String, bytes: Schema.Int, parent: Schema.String
  })),
  rechecked: Schema.optionalKey(Schema.Struct({
    parent: Schema.String, better: Schema.Array(Schema.Unknown), falls: Schema.Array(Schema.Unknown),
    facts: Schema.optionalKey(Schema.Array(Schema.Unknown))
  })),
  report: Schema.String, changes: Schema.Array(change), revision: Schema.optionalKey(Schema.String)
})
export const refusal = Schema.Struct({
  reason: Schema.Literals(["conflict", "invalid patch", "unused file", "build failed", "invalid report", "incomparable report",
    "base mismatch", "target missed", "duplicate", "made others worse", "verification failed", "review changed patch", "new frame part",
    "insufficient code gains", "repair gate failed", "code-right gate failed", "code-gain gate failed", "owner gate failed", "audit removal refused", "wrong value or name on the current game",
    "symbol map error on the current game", "code fall on the current game", "compiler check failed on the current game"]),
  detail: Schema.optionalKey(Schema.String), declines: Schema.optionalKey(Schema.Array(change))
})
export const outcome = Schema.Union([report, refusal])
export type Outcome = typeof outcome.Type
export type Measurement = typeof report.Type
const entry = Schema.Struct({
  seq: Schema.Number, at: Schema.Number, job: Schema.String, hash: Schema.String, result: outcome
})
export type Entry = typeof entry.Type
export const historyPath = (db: Database) => db.filename + ".builds.sqlite"
export function projection(history: Database) {
  return history.query("SELECT 1 FROM sqlite_master WHERE name='build_switch'").get()
    ? history.query<{ event: number }, []>("SELECT event FROM build_switch").get()?.event : undefined
}
// The first switch predates the generation marker. Later audits always have one.
export function needsProjection(history: Database, change: { seq: number; previous?: number }) {
  return change.previous ? projection(history) !== change.seq :
    !history.query("SELECT 1 FROM sqlite_master WHERE name='before_switch'").get()
}
export function anchor(db: Database) {
  return db.query<{ id: string }, []>("SELECT id FROM job ORDER BY rowid LIMIT 1").get()?.id
}

export function buildRows(db: Database, first: string, after = 0, through?: number) {
  // Return a contiguous prefix. A later report includes every earlier patch,
  // even if measurement timestamps arrived out of order.
  const stop = through === undefined ? null : db.query<{ seq: number }, [number]>(
    "SELECT seq FROM build WHERE at > ? ORDER BY seq LIMIT 1").get(through)
  const rows = db.query<{ seq: number; journal: string; at: number; job: string; hash: string; result: string }, [number, number]>(
    "SELECT * FROM build WHERE seq > ? AND seq < ? ORDER BY seq").all(after, stop?.seq ?? Number.MAX_SAFE_INTEGER)
  if (rows.some(row => row.journal !== first)) throw new Error("Build history belongs to a different journal")
  return rows
}

export function entries(db: Database, first: string, after = 0, through?: number): Entry[] {
  return buildRows(db, first, after, through).map(row =>
    Schema.decodeUnknownSync(entry)({ ...row, result: JSON.parse(row.result) }))
}

type CleanCheck = {
  id: number; build: number; revision: string; at: number; ms: number; manual: number
  status: "started" | "verified" | "mismatch" | "error"; differences: number
}

// A verifier updates an existing row on completion, independently of both
// cursors. Never invoke verifier recovery or copy its private output here.
export function readVerification(history: Database) {
  if (!history.query("SELECT 1 FROM sqlite_master WHERE name='verification'").get()) return
  const checks = history.query<CleanCheck, []>(`SELECT id,build,revision,at,ms,manual,
    CASE WHEN result->>'$.running' IS NOT NULL THEN 'started'
      WHEN result->>'$.equal'=1 THEN 'verified'
      WHEN result->>'$.equal'=0 THEN 'mismatch'
      ELSE 'error' END status,
    coalesce(json_array_length(result,'$.differences'),0) differences
    FROM verification ORDER BY id`).all()
  let blockedAt = 0, failures = 0, covered = 0
  for (const c of checks) {
    if (c.status === "started") continue
    if (c.status === "verified") {
      covered = Math.max(covered, c.build)
      failures = 0
      if (c.manual && c.build >= blockedAt) blockedAt = 0
    } else if (c.status === "mismatch" || ++failures >= 3) {
      blockedAt = Math.max(blockedAt, c.build)
    }
  }
  return { blockedAt, covered, failures, recent: checks.slice(-10).reverse() }
}

// A new measurement is independent of worker events. Keep its own cursor.
export function readBuilds(db: Database, after: number, through?: number, correctedThrough?: number,
  expectedGeneration?: number, readEntries = entries): {
  state: "ok" | "missing" | "unavailable"; builds: Entry[]; beforeCorrection?: number
  generation?: number
  verification?: ReturnType<typeof readVerification> | null
} {
  const path = historyPath(db)
  if (!existsSync(path)) return { state: "missing" as const, builds: [] }
  try {
    const history = new Database(path, { readonly: true })
    try {
      const first = anchor(db)
      if (!first && through !== undefined) return { state: "ok", builds: [] }
      return history.transaction(() => {
        const head = history.query<{ journal: string }, []>("SELECT journal FROM build WHERE seq=1").get()
        if (!first || (head && head.journal !== first)) throw new Error("Unrelated journal")
        const generation = projection(history)
        if (expectedGeneration && generation !== expectedGeneration) return { state: "unavailable" as const, builds: [] }
        let before: { exact: number } | null = null
        if (correctedThrough !== undefined) {
          // The switch commits before the corrected build rows are copied.
          // Never present the temporary baseline as a loss of all progress.
          if (!history.query("SELECT 1 FROM sqlite_master WHERE name='before_switch'").get() ||
              !history.query("SELECT 1 FROM build WHERE seq=?").get(correctedThrough))
            return { state: "unavailable" as const, builds: [] }
          before = history.query<{ exact: number }, [string]>(`SELECT result->>'$.exact' exact FROM before_switch
            WHERE journal=? AND result->>'$.report' IS NOT NULL ORDER BY seq DESC LIMIT 1`).get(first)
        }
        const builds = readEntries(history, first, after, through)
        let verification
        // A broken verification row must not hide a readable build series.
        if (through === undefined) {
          try { verification = readVerification(history) } catch { verification = null }
        }
        return { state: "ok" as const, builds, verification, ...(generation && { generation }),
          ...(before && { beforeCorrection: before.exact }) }
      })()
    } finally { history.close() }
  } catch {
    return { state: "unavailable" as const, builds: [] }
  }
}
