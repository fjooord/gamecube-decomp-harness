import type { Database } from "bun:sqlite"
import { resolve } from "node:path"
import { Effect, Schema } from "effect"
import { readJson, writeJson } from "../jobs"
import { upgradeQueue } from "../lead/schema"
import { sandbox, type Sandbox } from "../sandbox"
import type { Journal } from "../store"
import { anchor, outcome, report, type Entry, type Measurement, type Outcome } from "./history"

const corrections = Schema.Array(Schema.Struct({
  job: Schema.NonEmptyString, verdict: Schema.Literals(["natural", "nudge", "unsure"]), why: Schema.NonEmptyString
}))
const prepared = Schema.Struct({
  first: Schema.String, base: report,
  rows: Schema.Array(Schema.Struct({ job: Schema.String, hash: Schema.String, result: outcome }))
})
const hash = (data: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex")
type Patch = { job: string; symbol: string; unit: string; patch: string; verdict: string; started: number; ended: number }

// Read the same snapshot as the old measurement loop, including saved checks
// from interrupted write-ups. Only an explicit correction changes a verdict.
function plan(db: Database, file: string) {
  return Effect.gen(function* () {
    const first = anchor(db)
    if (!first) return yield* Effect.fail(new Error("The journal has no jobs"))
    const edits = yield* Schema.decodeUnknownEffect(corrections)(yield* readJson(file))
    const changes = new Map(edits.map(e => [e.job, e]))
    const exact = db.query<Patch, []>(`
      SELECT j.id job,j.symbol,j.started,j.ended,e.data->>'$.unit' unit,
        j.result->>'$.check.patch' patch,j.result->>'$.check.review.verdict' verdict
      FROM job j JOIN event e ON j.id=e.job AND e.kind='start'
      WHERE j.ended IS NOT NULL AND j.result->>'$.check.status'='passed'
        AND j.result->>'$.check.score_after'=100 AND length(j.result->>'$.check.patch')>0
      ORDER BY j.ended,j.rowid`).all()
    if (changes.size !== edits.length || exact.filter(p => changes.has(p.job)).length !== edits.length)
      return yield* Effect.fail(new Error("Each correction must name a different saved exact check in this journal"))
    const patches = exact.filter(p => (changes.get(p.job)?.verdict ?? p.verdict) === "natural")
    return { first, exact, patches, changes, digest: hash(JSON.stringify(edits)) }
  })
}

type Plan = Effect.Success<ReturnType<typeof plan>>

function replay(box: Sandbox, script: string, { patches, first }: Plan, base: Measurement, file?: string) {
  return Effect.gen(function* () {
    const prefix: Outcome[] = []
    if (file) {
      const prior = yield* Schema.decodeUnknownEffect(prepared)(yield* readJson(file))
      if (prior.first !== first || prior.base.report !== base.report || prior.base.revision !== base.revision)
        return yield* Effect.fail(new Error("Prepare from the same journal and game"))
      for (const p of patches) {
        const row = prior.rows[prefix.length]
        if (!row || row.job !== p.job || row.hash !== hash(p.patch)) break
        prefix.push(row.result)
      }
    }
    console.log(`Checking ${prefix.length} prepared results and building ${patches.length - prefix.length} patches`)
    const raw = yield* box.exec(["python3", "-c", script], JSON.stringify({ mode: "switch", patches, prefix }), 1800)
    const results = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(outcome)))(raw)
    if (results.length !== patches.length) return yield* Effect.fail(new Error("Incomplete switch results"))
    return patches.map(({ job, patch, symbol }, i) => {
      const result = results[i]
      if ("reason" in result) console.warn("Not integrated", job, symbol, result.reason)
      return { job, hash: hash(patch), result }
    })
  })
}

export const prepareSwitch = Effect.fn("engine.prepareSwitch")(function* (
  journal: Journal, game: string, image: string, verdicts: string, out: string
) {
  const start = Date.now()
  const work = yield* plan(journal.db, verdicts)
  const box = yield* sandbox({ game, image, commandSeconds: 300 })
  const script = yield* Effect.tryPromise(() => Bun.file(import.meta.dir + "/build.py").text())
  const raw = yield* box.exec(["python3", "-c", script], JSON.stringify({ mode: "start" }))
  const base = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(report))(raw)
  const rows = yield* replay(box, script, work, base)
  yield* writeJson(out, { first: work.first, base, rows })
  console.log(`Prepared ${rows.filter(r => "report" in r.result).length} matches in ${(Date.now() - start) / 1000}s`)
}, Effect.scoped)

export function switched(db: Database) {
  const row = db.query<{ data: string }, []>("SELECT data FROM event WHERE kind='switch' LIMIT 1").get()
  return row && JSON.parse(row.data) as { digest: string; base: Entry }
}

// The writer lock spans the replay. Hold a journal transaction only for the
// final decision. A kill after it can recreate the projection from events.
export const switchGame = Effect.fn("engine.switchGame")(function* (
  journal: Journal, game: string, box: Sandbox, script: string, base: Measurement,
  hasBaseline: boolean, verdicts: string, file?: string
) {
  const db = journal.db
  const work = yield* plan(db, verdicts)
  const prior = switched(db)
  if (prior) {
    if (prior.digest !== work.digest) return yield* Effect.fail(new Error("This journal already switched with other verdicts"))
    return
  }
  if (db.query("SELECT 1 FROM event WHERE kind='integration' LIMIT 1").get())
    return yield* Effect.fail(new Error("Cannot replace an existing shared game"))
  const old = db.query<{ game: string }, []>("SELECT game FROM lead_settings").get()
  if (!old) return yield* Effect.fail(new Error("Switch requires a persistent engine journal"))
  // sharedGame already checked a measured baseline. Otherwise compare both
  // prepared snapshots directly before allowing the lead to change folders.
  if (!hasBaseline) {
    const dir = resolve(old.game, "build/gc-base")
    const revision = yield* Effect.tryPromise(() => Bun.file(resolve(dir, "revision")).text())
    const raw = yield* Effect.tryPromise(() => Bun.file(resolve(dir, "report.json")).bytes())
    if (revision.trim() !== base.revision || hash(raw) !== base.report)
      return yield* Effect.fail(new Error("Prepared game differs from the original game"))
  }
  const rows = yield* replay(box, script, work, base, file)
  const last = rows.findLast(r => "report" in r.result)?.result
  const latest = last && "report" in last ? last : base
  if (last) {
    const raw = yield* box.exec(["python3", "-c", script], JSON.stringify({ mode: "verify" }))
    const verified = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(report))(raw)
    if (verified.report !== latest.report || verified.revision !== latest.revision)
      return yield* Effect.fail(new Error("Cannot reproduce the switched game"))
  }
  yield* Effect.try(() => db.transaction(() => {
    const first = work.first
    const at = db.query<{ started: number }, [string]>("SELECT started FROM job WHERE id=?").get(first)!.started
    journal.event(first, "switch", { digest: work.digest, base: { seq: 1, at, job: "", hash: "", result: base } })
    db.run("UPDATE lead_settings SET game=?", [resolve(game)])
    upgradeQueue(db)
    for (const { job, symbol, patch } of work.exact) {
      const correction = work.changes.get(job)
      if (!correction) continue
      const { verdict, why } = correction
      const review = { verdict, why, lines: [] }
      journal.event(job, "review", { ...review, function: symbol, patch, correction: true, ms: 0 })
      db.run(`UPDATE job SET result=json_set(result,'$.check.review',json(?)),
        status=CASE WHEN ?='nudge' THEN 'clue' ELSE status END WHERE id=?`, [JSON.stringify(review), verdict, job])
    }
    let parent = base.revision
    rows.forEach((row, i) => {
      journal.event(row.job, "integration", { ...row, seq: i + 2, at: work.patches[i].ended, parent })
      if ("report" in row.result) {
        parent = row.result.revision!
        db.run("UPDATE job SET result=json_set(result,'$.check.integrated',?) WHERE id=?", [parent, row.job])
      } else if (row.result.reason === "review changed patch") {
        const note = "Check and review the remaining changes after merging onto the shared game."
        db.run(`INSERT INTO lead_target(unit,symbol,source,note,imported)
          SELECT ?,symbol,source,?,? FROM job WHERE id=?`, [work.patches[i].unit, note,
          JSON.stringify({ patch: work.patches[i].patch, note, from: row.job }), row.job])
      }
    })
  }).immediate())
  console.log(`Switched to ${latest.exact}/${latest.total}. Integrated ${rows.filter(r => "report" in r.result).length} of ${work.exact.length} exact checks.`)
  return latest
})
