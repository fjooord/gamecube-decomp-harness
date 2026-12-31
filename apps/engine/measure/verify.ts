import { Database } from "bun:sqlite"
import { Effect, Schema } from "effect"
import { importApproval, importTakeout } from "../jobs"
import { started } from "../agent-home"
import { sameOwner } from "../lead/schema"
import { sandbox } from "../sandbox"
import { switched } from "./switch"
import { anchor, entries, historyPath, needsProjection, type Entry, type Measurement } from "./history"

const result = Schema.Struct({
  revision: Schema.String, equal: Schema.Boolean, error: Schema.optionalKey(Schema.String),
  differences: Schema.Array(Schema.Struct({
    unit: Schema.String, symbol: Schema.String, before: Schema.NullOr(Schema.Number), after: Schema.NullOr(Schema.Number)
  })),
  totals: Schema.optionalKey(Schema.Struct({
    exact: Schema.Number, total: Schema.Number, matchedBytes: Schema.Number, codeBytes: Schema.Number, report: Schema.String
  }))
})
type Result = typeof result.Type

// Verification never writes the worker journal or holds a transaction during a build.
export function verifications(history: Database) {
  // Upgrade in place. Old journals can have larger ids in an archived
  // generation than in the current table, including an empty current table.
  history.transaction(() => {
    const old = history.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='verification'").get()
    if (old?.sql.includes("AUTOINCREMENT")) return
    if (old) history.run("ALTER TABLE verification RENAME TO old_verification")
    history.run(`CREATE TABLE verification (
      id INTEGER PRIMARY KEY AUTOINCREMENT, build INTEGER NOT NULL, revision TEXT NOT NULL,
      at INTEGER NOT NULL, ms INTEGER NOT NULL, manual INTEGER NOT NULL, result TEXT NOT NULL)`)
    if (old) history.run("INSERT INTO verification SELECT * FROM old_verification; DROP TABLE old_verification")
    if (history.query("SELECT 1 FROM sqlite_master WHERE name='previous_verification'").get()) {
      history.run(`INSERT INTO sqlite_sequence(name,seq) SELECT 'verification',0
        WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='verification');
        UPDATE sqlite_sequence SET seq=max(seq,coalesce((SELECT max(id) FROM previous_verification),0))
        WHERE name='verification'`)
    }
  }).immediate()
  const accepted = history.query<{ seq: number }, []>(
    "SELECT seq FROM build WHERE seq>1 AND json_extract(result,'$.report') IS NOT NULL ORDER BY seq DESC LIMIT 1")
  type Attempt = { id: number; build: number; at: number; manual: number; result: string }
  const attempts = history.query<Attempt, []>("SELECT id,build,at,manual,result FROM verification ORDER BY id")
  const complete = history.query(`UPDATE verification SET ms=?-at,result=? WHERE id=?
    AND json_extract(result,'$.running') IS NOT NULL`)
  function state() {
    let blockedAt = 0, failures = 0, covered = 0, at = 0, running = false
    for (const row of attempts.all()) {
      const answer = JSON.parse(row.result)
      if (answer.running) {
        if (sameOwner(answer.running, answer.start)) { running = true; continue }
        if (complete.run(Date.now(), JSON.stringify({ error: "Verification process disappeared" }), row.id).changes)
          console.error("CLEAN VERIFICATION INTERRUPTED. Build", row.build, "needs another check.")
        else return state() // Another process finished or recovered it first.
      }
      at = row.at
      if (answer.equal === true) {
        covered = Math.max(covered, row.build)
        failures = 0
        if (row.manual && row.build >= blockedAt) blockedAt = 0
      } else if (answer.equal === false || ++failures >= 3) {
        blockedAt = Math.max(blockedAt, row.build)
      }
    }
    return { blockedAt, failures, covered, at, running }
  }
  const blocked = () => state().blockedAt > 0
  return {
    blocked,
    canReplace() {
      const s = state()
      return !s.running && !s.blockedAt
    },
    due(now: number) {
      const s = state()
      if (s.blockedAt || s.running) return false
      if (s.failures) return now - s.at >= 30_000
      return now - s.at >= 3_600_000 && (accepted.get()?.seq ?? 0) > s.covered
    },
    begin(build: number, revision: string, manual: boolean) {
      const owner = { running: process.pid, start: process.platform === "linux" ? started(process.pid) : null }
      const id = history.run("INSERT INTO verification(build,revision,at,ms,manual,result) VALUES (?,?,?,?,?,?)",
        [build, revision, Date.now(), 0, +manual, JSON.stringify(owner)]).lastInsertRowid
      return (data: Result | { error: string }) => {
        if (complete.run(Date.now(), JSON.stringify(data), id).changes && !("equal" in data))
          console.error("CLEAN VERIFICATION ERROR.", data.error, blocked()
            ? "Integration stopped. Run engine verify." : "Retry due in 30 seconds.")
      }
    }
  }
}

export const verify = Effect.fn("engine.verify")(function* (db: Database, game: string, image: string, manual: boolean) {
  const first = anchor(db)
  if (!first) return yield* Effect.fail(new Error("The journal has no jobs"))
  const history = yield* Effect.acquireRelease(Effect.try(() => new Database(historyPath(db), { create: false })),
    h => Effect.sync(() => h.close()))
  history.run("PRAGMA busy_timeout=5000")
  const checks = verifications(history)
  const reserve = history.transaction(() => {
    const change = switched(db)
    if (change && needsProjection(history, change))
      throw new Error("Restart the engine to restore the corrected build history before verifying")
    const builds = entries(history, first).filter((e): e is Entry & { result: Measurement } => "report" in e.result)
    const latest = builds.at(-1)
    if (!latest) throw new Error("No recorded game to verify")
    return { builds, latest, complete: checks.begin(latest.seq, latest.result.revision ?? "", manual) }
  }).immediate
  const { builds, latest, complete } = yield* Effect.try({
    try: () => reserve(), catch: cause => cause instanceof Error ? cause : new Error(String(cause))
  })
  yield* Effect.addFinalizer(() => Effect.sync(() => { complete({ error: "Verification did not complete" }) }))
  const lookup = db.query<{ unit: string; symbol: string; started: number; patch: string; audit: string | null; falls: string | null; repair: string | null; permit: string | null; codeRight: number | null; codeGain: number | null; sizes: string | null; gameValues: string | null }, [string]>(`
    SELECT e.data->>'$.unit' unit, j.symbol, j.started, j.result->>'$.check.patch' patch,
      CASE WHEN j.result->>'$.check.fresh'=1 AND j.result->>'$.check.code_gain'=1
        AND j.result->>'$.check.status'='passed' AND j.result->>'$.check.review.verdict'='natural'
        AND j.result->>'$.check.integrated' IS NOT NULL THEN 1 END codeGain,
      CASE WHEN j.result->>'$.check.fresh'=1 AND j.result->>'$.check.code_right'=1 AND j.result->>'$.check.stack_only'=1
        AND j.result->>'$.check.status'='passed' AND j.result->>'$.check.review.verdict'='natural'
        AND j.result->>'$.check.integrated' IS NOT NULL THEN 1 END codeRight,
      CASE WHEN j.result->>'$.check.status'='passed' AND j.result->>'$.check.fresh'=1 AND
        (j.result->>'$.check.score_after'=100 OR (j.result->>'$.check.repair'=1 AND length(j.result->>'$.check.support')>0))
        THEN j.result->>'$.check.falls' END falls,
      CASE WHEN j.result->>'$.check.fresh'=1 AND j.result->>'$.check.repair'=1 AND j.result->>'$.check.status'='passed'
        AND j.result->>'$.check.review.verdict'='natural' THEN j.result->>'$.check.better' END repair,
      j.result->>'$.check.takeout' audit, j.result->>'$.check.allow' permit, j.result->>'$.check.sizes' sizes, j.result->>'$.check.values' gameValues
    FROM job j JOIN event e ON j.id=e.job AND e.kind='start' WHERE j.id=?`)
  const patches = builds.slice(1).map(({ job, hash, result }) => {
    const item = lookup.get(job)
    if (!!result.repair !== !!item?.repair) throw new Error("Missing or inconsistent shared repair proof")
    if (!!result.codeGain !== !!item?.codeGain || (result.codeGain &&
        (result.codeGain.unit !== item?.unit || result.codeGain.symbol !== item.symbol)))
      throw new Error("Missing or inconsistent code gain proof")
    if (!!result.codeRight !== !!item?.codeRight || (result.codeRight &&
        (result.codeRight.unit !== item?.unit || result.codeRight.symbol !== item.symbol)))
      throw new Error("Missing or inconsistent code-right proof")
    const allow = importApproval(db, job, item?.permit ?? null)
    if (item?.permit && !allow) throw new Error("Missing or inconsistent import approval")
    const takeout = item?.audit && importTakeout(db, job, item.patch, item.audit)
    if (!!takeout !== !!result.auditProof) throw new Error("Missing or inconsistent audit proof")
    return { ...item, allow, takeout, gainProof: result.codeGain, auditProof: result.auditProof, falls: JSON.parse(item?.falls ?? "[]"), repair: item?.repair && JSON.parse(item.repair),
      facts: [...JSON.parse(item?.sizes ?? "[]"), ...JSON.parse(item?.gameValues ?? "[]")],
      hash, changes: result.changes, rechecked: result.rechecked }
  })
  const input = JSON.stringify({ mode: "clean", baseline: builds[0].result.revision,
    revision: latest.result.revision, totals: latest.result, patches })
  const script = yield* Effect.tryPromise(() => Bun.file(import.meta.dir + "/build.py").text())
  const box = yield* sandbox({ game, image, cpus: 6, commandSeconds: 600 })
  const output = yield* box.exec(["python3", "-c", script], input)
  const data = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(result))(output)
  complete(data)
  if (!data.equal) {
    console.error("CLEAN BUILD MISMATCH. Integration stopped.", data.revision, data.error ?? data.differences.slice(0, 8))
    return yield* Effect.fail(new Error("Clean build differs from the recorded game. Inspect the verification history."))
  }
  console.log("Clean build verified", data.revision, data.totals?.exact, "/", data.totals?.total)
}, Effect.scoped)
