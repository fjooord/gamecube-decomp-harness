import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { Schema } from "effect"

const change = Schema.Struct({
  unit: Schema.String, symbol: Schema.String, before: Schema.Number, after: Schema.Number
})
export const report = Schema.Struct({
  exact: Schema.Number, total: Schema.Number, matchedBytes: Schema.Number, codeBytes: Schema.Number,
  targets: Schema.optionalKey(Schema.Number),
  report: Schema.String, changes: Schema.Array(change), revision: Schema.optionalKey(Schema.String)
})
export const refusal = Schema.Struct({
  reason: Schema.Literals(["conflict", "invalid patch", "unused file", "build failed", "invalid report", "incomparable report",
    "base mismatch", "target missed", "duplicate", "made others worse"]),
  declines: Schema.optionalKey(Schema.Array(change))
})
export const outcome = Schema.Union([report, refusal])
export type Outcome = typeof outcome.Type
export type Measurement = typeof report.Type
const entry = Schema.Struct({
  seq: Schema.Number, at: Schema.Number, job: Schema.String, hash: Schema.String, result: outcome
})
export type Entry = typeof entry.Type
export const historyPath = (db: Database) => db.filename + ".builds.sqlite"
export function anchor(db: Database) {
  return db.query<{ id: string }, []>("SELECT id FROM job ORDER BY rowid LIMIT 1").get()?.id
}

export function entries(db: Database, first: string, after = 0): Entry[] {
  const rows = db.query<{ seq: number; journal: string; at: number; job: string; hash: string; result: string }, [number]>(
    "SELECT * FROM build WHERE seq > ? ORDER BY seq").all(after)
  return rows.map(row => {
    if (row.journal !== first) throw new Error("Build history belongs to a different journal")
    return Schema.decodeUnknownSync(entry)({ ...row, result: JSON.parse(row.result) })
  })
}

// A new measurement is independent of worker events. Keep its own cursor.
export function readBuilds(db: Database, after: number): { state: "ok" | "missing" | "unavailable"; builds: Entry[] } {
  const path = historyPath(db)
  if (!existsSync(path)) return { state: "missing" as const, builds: [] }
  try {
    const history = new Database(path, { readonly: true })
    try {
      const first = anchor(db)
      const head = history.query<{ journal: string }, []>("SELECT journal FROM build WHERE seq=1").get()
      if (!first || (head && head.journal !== first)) throw new Error("Unrelated journal")
      const builds = entries(history, first, after)
      return { state: "ok" as const, builds }
    } finally { history.close() }
  } catch {
    return { state: "unavailable" as const, builds: [] }
  }
}
