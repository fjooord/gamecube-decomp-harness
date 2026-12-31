import type { Database } from "bun:sqlite"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Schema } from "effect"
import { anchor, readBuilds, type Entry, type Measurement } from "../measure/history"
import { codePercent } from "../measure/progress"
import { project, sourcePath } from "../jobs"
import type { Job } from "../queue"

const number = Schema.Union([Schema.Number, Schema.NumberFromString])
const validSource = Schema.is(sourcePath)
const whole = Schema.Struct({
  measures: Schema.Struct({ matched_code: number, total_code: number, total_functions: number,
    matched_functions: Schema.optionalKey(number) }),
  units: Schema.Array(Schema.Struct({ name: Schema.String, functions: Schema.optionalKey(Schema.Array(Schema.Struct({
    name: Schema.NonEmptyString, size: number, fuzzy_match_percent: Schema.optionalKey(Schema.Number)
  }))) }))
})
export const key = (j: Pick<Job, "unit" | "symbol">) => JSON.stringify([j.unit, j.symbol])
type Target = Job & { score: number; size: number }

// gc-base supplies the names and sizes. The collector stores the entire
// difference from one accepted report to the next, including collateral gains.
export class Catalog {
  readonly targets = new Map<string, Target>()
  private points: Array<{ at: number; result: Measurement }> = []
  readonly refused: Entry[] = []
  private seq = 0
  private generation: number | undefined
  constructor(private db: Database, private game: string) {
    const raw = readFileSync(resolve(game, "build/gc-base/report.json"))
    const { units, measures: m } = Schema.decodeUnknownSync(Schema.fromJsonString(whole))(raw.toString())
    const index = Schema.decodeUnknownSync(Schema.fromJsonString(project))(readFileSync(resolve(game, "objdiff.json"), "utf8"))
    const sources = new Map(index.units.map(u => [u.name, u.metadata?.source_path]))
    let exact = 0
    for (const { name: unit, functions } of units) for (const f of functions ?? []) {
      const score = f.fuzzy_match_percent ?? 0
      const target = { unit, symbol: f.name, size: f.size, score, source: sources.get(unit) ?? "" }
      if (score === 100) exact++
      if (score < 0 || score > 100 || this.targets.has(key(target))) throw new Error("Rebuild the invalid game report.")
      this.targets.set(key(target), target)
    }
    if (!m.total_code || exact !== (m.matched_functions ?? 0) || this.targets.size !== m.total_functions)
      throw new Error("Rebuild the inconsistent game report.")
    this.points.push({ at: 0, result: { exact, total: m.total_functions, matchedBytes: m.matched_code,
      codeBytes: m.total_code, changes: [], report: new Bun.CryptoHasher("sha256").update(raw).digest("hex") } })
  }

  refresh() {
    if (!anchor(this.db)) return
    const { state, builds, generation } = readBuilds(this.db, this.seq)
    if (state === "unavailable" || (this.seq && state === "missing"))
      throw new Error("Check the journal's .builds.sqlite file and retry.")
    if (this.seq && generation !== this.generation) {
      // A lead can stay connected while the engine rebuilds a shorter series.
      const fresh = new Catalog(this.db, this.game)
      fresh.refresh()
      Object.assign(this, fresh)
      return
    }
    this.generation = generation
    for (const row of builds) {
      const m = row.result
      if (row.seq !== this.seq + 1) throw new Error("Restore the missing build history and reconnect.")
      if ("report" in m) {
        const base = this.points[0].result
        if ((!this.seq && base.report !== m.report) || base.total !== m.total ||
            m.changes.some(c => this.targets.get(key(c))?.score !== c.before))
          throw new Error("Use the game and build history that belong to this journal.")
        for (const change of m.changes) this.targets.get(key(change))!.score = change.after
        this.points.push({ at: row.at, result: { ...m, changes: [] } })
      } else if (m.reason !== "duplicate") this.refused.push(row)
      this.seq = row.seq
    }
  }

  open(job: Pick<Job, "unit" | "symbol">) {
    const t = this.targets.get(key(job))
    return t && t.score < 100 && validSource(t.source) ? t : undefined
  }

  progress() {
    const since = new Date().setHours(0, 0, 0, 0)
    const { at, result: last } = this.points.at(-1)!
    const start = this.points.findLast(p => p.at < since)!.result
    return { at: at || null, exact: last.exact, total: last.total, matchedBytes: last.matchedBytes,
      codeBytes: last.codeBytes, codePercent: codePercent(last), today: {
        exact: last.exact - start.exact, matchedBytes: last.matchedBytes - start.matchedBytes,
        percentagePoints: codePercent(last) - codePercent(start) } }
  }
}
