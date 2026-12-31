import type { Database } from "bun:sqlite"
import { Schema } from "effect"
import { buildRows, readBuilds, refusal, report, type Entry } from "../measure/history"

export type BuildIssue = {
  seq: number; at: number; job: string; missing: string; kind: "refusal" | "measurement" | "details"
}

const decodeReport = Schema.decodeUnknownOption(report)
const decodeRefusal = Schema.decodeUnknownOption(refusal)
const details = {
  changes: "function changes", rechecked: "compiler recheck", codeRight: "stack status", codeGain: "code errors outside the stack frame",
  repair: "repair status", targets: "target count", revision: "revision"
} as const

// Only the viewer can omit unreadable details. The writer, lead and verifier
// still require every entry, and the journal and correction guards apply here too.
export function viewerHistory(db: Database, after: number, through?: number, correctedThrough?: number,
  generation?: number) {
  const buildIssues: BuildIssue[] = []
  const history = readBuilds(db, after, through, correctedThrough, generation, (history, first, cursor, until) => {
    const builds: Entry[] = []
    for (const { seq, at, job, hash, result } of buildRows(history, first, cursor, until)) {
      let data: Record<string, unknown>
      try { data = JSON.parse(result) } catch { data = {} }
      if (!data || typeof data !== "object") data = {}
      const missing: string[] = []
      const refused = "reason" in data && !("report" in data)
      const fields = refused ? refusal.fields : report.fields
      for (const key of Object.keys(data)) {
        if (!Object.hasOwn(fields, key)) missing.push(/^[a-zA-Z_][a-zA-Z_0-9]{0,39}$/.test(key) ? key : "unknown field")
      }
      if (refused) {
        if (data.declines !== undefined && !Schema.is(refusal.fields.declines)(data.declines)) {
          delete data.declines
          missing.push("declines")
        }
      } else {
        for (const key of Object.keys(details) as (keyof typeof details)[]) {
          if (key !== "changes" && data[key] === undefined) continue
          if (Schema.is(report.fields[key])(data[key])) continue
          missing.push(details[key])
          if (key === "changes") data.changes = []
          else delete data[key]
        }
      }
      const parsed = refused ? decodeRefusal(data) : decodeReport(data)
      if (parsed._tag === "Some") builds.push({ seq, at, job, hash, result: parsed.value })
      else missing.push(refused ? "refusal reason" : "full-build measurement")
      if (missing.length) buildIssues.push({ seq, at, job, missing: missing.join(", "),
        kind: parsed._tag === "Some" ? "details" : refused ? "refusal" : "measurement" })
    }
    return builds
  })
  return history.state === "ok" && buildIssues.length ? { ...history, buildIssues } : history
}
