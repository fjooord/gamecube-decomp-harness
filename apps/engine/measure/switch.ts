import type { Database } from "bun:sqlite"
import { resolve } from "node:path"
import { Effect, Schema } from "effect"
import { importApproval, importTakeout, readJson, writeJson, type Approval, type Takeout } from "../jobs"
import { completeTargets, upgradeQueue } from "../lead/schema"
import { consistent, decisionFields, reviewFields, type Verdict } from "../review"
import { importEvidence, logArgs, logDirectory } from "../tries"
import { sandbox, type Sandbox } from "../sandbox"
import type { Journal } from "../store"
import { anchor, outcome, report, type Entry, type Measurement, type Outcome } from "./history"

const corrections = Schema.Array(Schema.Struct({
  takeout: Schema.optionalKey(Schema.Never),
  job: Schema.NonEmptyString, verdict: Schema.Literals(["natural", "nudge", "unsure"]), why: Schema.NonEmptyString,
  lines: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)), ...reviewFields
}))
const prepared = Schema.Struct({
  first: Schema.String, base: report, checkedParts: Schema.optionalKey(Schema.Boolean),
  rows: Schema.Array(Schema.Struct({ job: Schema.String, hash: Schema.String, result: outcome }))
})
const hash = (data: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex")
type Patch = { sourceReview: number | null; warnings: string | null; better: string | null; frames: string | null; job: string; symbol: string; unit: string; patch: string; verdict: string; started: number; ended: number
  audit: string | null; takeout?: Takeout
  integrated: string | null; review: string | null; falls: string | null; repair: string | null
  permit: string | null; allow?: Approval; codeRight: number | null; codeGain: number | null; parent: string | null; support: string | null; sizes: string | null; gameValues: string | null }

// Read the same snapshot as the old measurement loop, including saved checks
// from interrupted write-ups. Only an explicit correction changes a verdict.
function plan(db: Database, file: string) {
  return Effect.gen(function* () {
    const first = anchor(db)
    if (!first) return yield* Effect.fail(new Error("The journal has no jobs"))
    const edits = yield* Schema.decodeUnknownEffect(corrections)(yield* readJson(file))
    if (!edits.every(consistent)) return yield* Effect.fail(new Error("Review class or hint contradicts its verdict"))
    const changes = new Map(edits.map(e => [e.job, e]))
    const prior = switched(db)
    const exact = db.query<Patch, []>(`
      SELECT j.id job,j.symbol,j.started,j.ended,e.data->>'$.unit' unit,
        j.result->>'$.check.source_review' sourceReview,
        CASE WHEN j.result->>'$.check.source_review'=1 THEN j.result->>'$.check.warnings' END warnings,
        CASE WHEN j.result->>'$.check.source_review'=1 THEN j.result->>'$.check.better' END better,
        j.result->>'$.check.frame_parts' frames, j.result->>'$.check.patch' patch,j.result->>'$.check.review.verdict' verdict,
        j.result->>'$.check.integrated' integrated,j.result->>'$.check.review' review,
        CASE WHEN j.result->>'$.check.fresh'=1 AND j.result->>'$.check.code_gain'=1
          AND j.result->>'$.check.integrated' IS NOT NULL THEN 1 END codeGain,
        CASE WHEN j.result->>'$.check.fresh'=1 AND j.result->>'$.check.stack_only'=1
          AND j.result->>'$.check.code_right'=1 AND j.result->>'$.check.integrated' IS NOT NULL THEN 1 END codeRight,
        j.result->>'$.check.allow' permit, j.result->>'$.check.commit' parent,j.result->>'$.check.support' support,j.result->>'$.check.sizes' sizes,
        j.result->>'$.check.values' gameValues, j.result->>'$.check.takeout' audit,
        CASE WHEN j.result->>'$.check.fresh'=1 AND
          (j.result->>'$.check.score_after'=100 OR (j.result->>'$.check.repair'=1 AND length(j.result->>'$.check.support')>0))
          THEN j.result->>'$.check.falls' END falls,
        CASE WHEN j.result->>'$.check.fresh'=1 AND j.result->>'$.check.repair'=1
          THEN j.result->>'$.check.better' END repair
      FROM job j JOIN event e ON j.id=e.job AND e.kind='start'
      WHERE (j.ended IS NOT NULL OR integrated IS NOT NULL) AND j.result->>'$.check.status'='passed'
        AND (j.result->>'$.check.score_after'=100 OR repair IS NOT NULL OR codeRight=1 OR codeGain=1 OR audit IS NOT NULL) AND length(j.result->>'$.check.patch')>0
      ORDER BY j.ended,j.rowid`).all()
    for (const p of exact) if (p.audit) p.takeout = importTakeout(db, p.job, p.patch, p.audit)
    for (const p of exact) if (p.permit) {
      const allow = importApproval(db, p.job, p.permit)
      if (!allow) return yield* Effect.fail(new Error("Missing or inconsistent import approval"))
      p.allow = allow
    }
    if (changes.size !== edits.length || exact.filter(p => changes.has(p.job)).length !== edits.length)
      return yield* Effect.fail(new Error("Each correction must name a different saved match, repair or code-right result in this journal"))
    const natural = (p: Patch) => (changes.get(p.job)?.verdict ?? p.verdict) === "natural"
    const patches: Patch[] = [], prefix: Outcome[] = [], previousMatches: Measurement["changes"][number][] = []
    if (!prior) patches.push(...exact.filter(natural))
    else {
      // Publication can precede the end of a write-up, and two write-ups can
      // finish out of order. Never resurrect an earlier refused candidate.
      const accepted = new Map(exact.filter(p => p.integrated).map(p => [p.job, p]))
      const published = db.query<{ data: string }, [number]>(`
        SELECT data FROM event WHERE rowid>? AND kind='integration'
          AND data->>'$.result.report' IS NOT NULL ORDER BY rowid`).all(prior.seq)
      let unchanged = true
      for (const { data } of published) {
        const row: Entry & { parent: string } = JSON.parse(data)
        const p = accepted.get(row.job)
        if (!p || hash(p.patch) !== row.hash || !("report" in row.result) || p.integrated !== row.result.revision
            || !!p.codeRight !== !!row.result.codeRight || !!p.codeGain !== !!row.result.codeGain || !!p.takeout !== !!row.result.auditProof)
          return yield* Effect.fail(new Error("Published patch and saved check disagree"))
        accepted.delete(row.job)
        previousMatches.push(...row.result.changes.filter(c => c.before < 100 && c.after === 100))
        if (!natural(p)) { unchanged = false; continue }
        patches.push({ ...p, ended: row.at, parent: row.parent })
        if (unchanged) prefix.push(row.result)
      }
      if (accepted.size) return yield* Effect.fail(new Error("Missing publication in the journal"))
    }
    return { db, first, exact, patches, prefix, prior, previousMatches, changes, digest: hash(JSON.stringify(edits)) }
  })
}

type Plan = Effect.Success<ReturnType<typeof plan>>

function replay(box: Sandbox, script: string, { db, patches, first, prefix }: Plan, base: Measurement, file?: string) {
  return Effect.gen(function* () {
    if (file) {
      const prior = yield* Schema.decodeUnknownEffect(prepared)(yield* readJson(file))
      if (prior.first !== first || prior.base.report !== base.report || prior.base.revision !== base.revision)
        return yield* Effect.fail(new Error("Prepare from the same journal and game"))
      const saved: Outcome[] = []
      for (const p of patches) {
        const row = prior.rows[saved.length]
        if (!row || row.job !== p.job || row.hash !== hash(p.patch)) break
        saved.push(row.result)
      }
      // An older preparation may have carried an exact match across a change of parent unchecked.
      if (prior.checkedParts && saved.length > prefix.length) prefix = saved
    }
    console.log(`Checking ${prefix.length} prepared results and building ${patches.length - prefix.length} patches`)
    const raw = yield* box.exec(["python3", "-c", script], JSON.stringify({ mode: "switch",
      patches: patches.map(({ job, symbol, unit, patch, started, frames, sourceReview, warnings, better, falls, repair, codeRight, codeGain, parent, support, allow, takeout, sizes, gameValues }) =>
        ({ job, symbol, unit, patch, started, codeRight, codeGain, parent, support, allow, takeout,
          logArgs: [...(sourceReview ? ["--source-review"] : []), ...logArgs(importEvidence(db, job))],
          reviewedImpact: sourceReview ? { warnings: JSON.parse(warnings ?? "[]"), better: JSON.parse(better ?? "[]"),
            falls: JSON.parse(falls ?? "[]") } : undefined,
          falls: JSON.parse(falls ?? "[]"), repair: repair && JSON.parse(repair),
          reviewedParts: (JSON.parse(frames ?? "[]") as { id: string }[]).map(p => p.id),
          facts: [...JSON.parse(sizes ?? "[]"), ...JSON.parse(gameValues ?? "[]")] })), prefix }), 1800)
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
  journal: Journal, game: string, image: string, verdicts: string, out: string, previous?: string
) {
  const start = Date.now()
  const work = yield* plan(journal.db, verdicts)
  // The compiler compares a moved partial result against its actual replay parent.
  // Only the disposable builder's own copy of gc-base can be refreshed.
  const triesDirectory = yield* logDirectory(journal.db, "replay")
  const box = yield* sandbox({ game, image, commandSeconds: 300, triesDirectory }, yield* Effect.scope)
  const script = yield* Effect.tryPromise(() => Bun.file(import.meta.dir + "/build.py").text())
  const raw = yield* box.exec(["python3", "-c", script], JSON.stringify({ mode: "start" }))
  const base = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(report))(raw)
  const rows = yield* replay(box, script, work, base, previous)
  yield* writeJson(out, { first: work.first, base, rows, checkedParts: true })
  console.log(`Prepared ${rows.filter(r => "report" in r.result).length} patches in ${(Date.now() - start) / 1000}s`)
}, Effect.scoped)

export function switched(db: Database) {
  const row = db.query<{ seq: number; data: string }, []>(
    "SELECT rowid seq,data FROM event WHERE kind='switch' ORDER BY rowid DESC LIMIT 1").get()
  return row && { ...JSON.parse(row.data) as { digest: string; base: Entry; previous?: number }, seq: row.seq }
}

// The writer lock spans the replay. Hold a journal transaction only for the
// final decision. A kill after it can recreate the projection from events.
export const switchGame = Effect.fn("engine.switchGame")(function* (
  journal: Journal, game: string, box: Sandbox, script: string, base: Measurement,
  hasBaseline: boolean, verdicts: string, publish: (commit: () => void) => void, file?: string
) {
  const db = journal.db
  const work = yield* plan(db, verdicts)
  const { prior } = work
  // A subsequent audit can withdraw an acceptance. It cannot approve an
  // excluded patch or turn an earlier conflict into a new candidate.
  const affected = work.exact.filter(p => {
    const next = work.changes.get(p.job)
    if (!next || !prior) return !!next
    if (p.integrated && next.verdict !== "natural") return true
    if (!next.class || p.verdict !== next.verdict) return false
    const old: Verdict = JSON.parse(p.review!)
    return JSON.stringify(decisionFields(old)) !== JSON.stringify(decisionFields(next))
      || (next.lines !== undefined && JSON.stringify(old.lines) !== JSON.stringify(next.lines))
  })
  function correct() {
    for (const { job, symbol, patch, integrated, review: previous } of affected) {
      const change = work.changes.get(job)!
      const priorLines = previous && change.verdict === "nudge" ? JSON.parse(previous).lines : undefined
      const review = { ...decisionFields(change), lines: change.lines ?? priorLines ?? [] }
      const withdrawn = !!integrated && review.verdict !== "natural"
      journal.event(job, "review", { ...review, function: symbol, patch, correction: true, ms: 0, ...(withdrawn && { withdrawn }) })
      db.run(`UPDATE job SET result=json_set(CASE WHEN ? THEN json_remove(result,'$.check.integrated','$.origin')
          ELSE result END,'$.check.review',json(?)),
        status=CASE WHEN ?='nudge' THEN 'clue' ELSE status END WHERE id=?`, [+withdrawn, JSON.stringify(review), review.verdict, job])
    }
  }
  if (prior && !affected.some(p => p.integrated && work.changes.get(p.job)!.verdict !== "natural")) {
    if (affected.length) yield* Effect.try(() => db.transaction(correct).immediate())
    return
  }
  if (!prior && db.query("SELECT 1 FROM event WHERE kind='integration' LIMIT 1").get())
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
  if (prior && rows.some(row => "reason" in row.result &&
      ["invalid report", "incomparable report", "base mismatch", "verification failed", "compiler check failed on the current game"].includes(row.result.reason)))
    return yield* Effect.fail(new Error("Cannot validate the replayed game. Check the refused jobs before applying the audit."))
  const last = rows.findLast(r => "report" in r.result)?.result
  const latest = last && "report" in last ? last : base
  if (last) {
    const raw = yield* box.exec(["python3", "-c", script], JSON.stringify({ mode: "verify", baseline: base.revision }))
    const verified = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(report))(raw)
    if (verified.report !== latest.report || verified.revision !== latest.revision)
      return yield* Effect.fail(new Error("Cannot reproduce the switched game"))
  }
  const commit = db.transaction(() => {
    const first = work.first
    const at = db.query<{ started: number }, [string]>("SELECT started FROM job WHERE id=?").get(first)!.started
    journal.event(first, "switch", { digest: work.digest, ...(prior && { previous: prior.seq }),
      base: { seq: 1, at, job: "", hash: "", result: base } })
    db.run("UPDATE lead_settings SET game=?", [resolve(game)])
    upgradeQueue(db)
    correct()
    let parent = base.revision
    rows.forEach((row, i) => {
      journal.event(row.job, "integration", { ...row, seq: i + 2, at: work.patches[i].ended, parent,
        ...(prior && { audit: true }) })
      if ("report" in row.result) {
        parent = row.result.revision!
        db.run("UPDATE job SET result=json_set(result,'$.check.integrated',?) WHERE id=?", [parent, row.job])
      } else if (prior) {
        db.run(`UPDATE job SET status='rejected',result=json_set(json_remove(result,'$.check.integrated','$.origin'),
          '$.stoppedBy',?) WHERE id=?`, [row.result.reason, row.job])
      }
      if ("reason" in row.result && !work.patches[i].takeout && (row.result.reason === "new frame part" ||
          ((!prior || work.patches[i].sourceReview) && row.result.reason === "review changed patch"))) {
        const note = "Check and review the remaining changes after merging onto the shared game."
        const { unit, patch, codeRight, codeGain, allow, support, repair } = work.patches[i]
        db.run(`INSERT INTO lead_target(unit,symbol,source,note,imported)
          SELECT ?,symbol,source,?,? FROM job WHERE id=?`, [unit, note,
          JSON.stringify({ patch, note, from: row.job, code_right: !!codeRight, code_gain: !!codeGain,
            allow, support, repair: !!repair, reviewFrames: row.result.reason === "new frame part" }), row.job])
      }
    })
    // A retired waiting entry never had a worker job. Restore its original
    // note, budget and position, unless a later reservation already exists.
    const reopen = db.query(`UPDATE OR IGNORE lead_target SET state='waiting'
      WHERE unit=? AND symbol=? AND state='done' AND job IS NULL`)
    for (const c of work.previousMatches) reopen.run(c.unit, c.symbol)
    for (const row of rows) if ("report" in row.result) completeTargets(db, row.result)
  }).immediate
  yield* Effect.try({ try: () => publish(commit), catch: cause => cause instanceof Error ? cause : new Error(String(cause)) })
  console.log(`Switched to ${latest.exact}/${latest.total}. Integrated ${rows.filter(r => "report" in r.result).length} of ${work.exact.length} checked patches.`)
  return latest
})
