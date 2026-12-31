import { Database } from "bun:sqlite"
import { Effect, Schema } from "effect"
import { sandbox } from "../sandbox"
import { anchor, entries, historyPath, type Entry, type Measurement } from "./history"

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
  history.run(`CREATE TABLE IF NOT EXISTS verification (
    id INTEGER PRIMARY KEY, build INTEGER NOT NULL, revision TEXT NOT NULL,
    at INTEGER NOT NULL, ms INTEGER NOT NULL, manual INTEGER NOT NULL, result TEXT NOT NULL)`)
  const last = history.query<{ build: number; at: number }, []>("SELECT build,at FROM verification ORDER BY id DESC LIMIT 1")
  const accepted = history.query<{ seq: number }, []>(
    "SELECT seq FROM build WHERE seq>1 AND json_extract(result,'$.report') IS NOT NULL ORDER BY seq DESC LIMIT 1")
  // Only an explicit successful recheck at this version or later clears a
  // failure. A slower, older check can finish after a more recent one.
  const failure = history.query(`
    SELECT 1 FROM verification bad WHERE NOT json_extract(bad.result,'$.equal')
    AND NOT EXISTS (SELECT 1 FROM verification ok WHERE ok.manual AND ok.id>bad.id
      AND ok.build>=bad.build AND json_extract(ok.result,'$.equal')) LIMIT 1`)
  const blocked = () => !!failure.get()
  return {
    blocked,
    due(now: number) {
      const previous = last.get()
      return !blocked() && (!previous || now - previous.at >= 3_600_000)
        && (accepted.get()?.seq ?? 0) > (previous?.build ?? 0)
    },
    begin(build: number, revision: string, manual: boolean) {
      // Count the start toward the cooldown even if the process is killed.
      const start = Date.now()
      const id = history.run("INSERT INTO verification(build,revision,at,ms,manual,result) VALUES (?,?,?,?,?,?)",
        [build, revision, start, 0, +manual, JSON.stringify({ running: process.pid })]).lastInsertRowid
      return (data: Result | { error: string }) => history.run(
        "UPDATE verification SET ms=?,result=?,revision=? WHERE id=? AND json_extract(result,'$.running') IS NOT NULL",
        [Date.now() - start, JSON.stringify(data), "revision" in data ? data.revision : revision, id])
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
  const builds = entries(history, first).filter((e): e is Entry & { result: Measurement } => "report" in e.result)
  const latest = builds.at(-1)
  if (!latest) return yield* Effect.fail(new Error("No recorded game to verify"))
  const complete = checks.begin(latest.seq, latest.result.revision ?? "", manual)
  yield* Effect.addFinalizer(() => Effect.sync(() => { complete({ error: "Verification did not complete" }) }))
  const lookup = db.query<{ unit: string; symbol: string; started: number; patch: string }, [string]>(`
    SELECT json_extract(e.data,'$.unit') unit, j.symbol, j.started, json_extract(j.result,'$.check.patch') patch
    FROM job j JOIN event e ON j.id=e.job AND e.kind='start' WHERE j.id=?`)
  const patches = builds.slice(1).map(({ job, hash, result }) => ({ ...lookup.get(job), hash, changes: result.changes }))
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
