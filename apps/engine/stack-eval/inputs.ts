import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { promisify } from "node:util"
import { Data, Effect, Schema } from "effect"
import { incomplete } from "../facts"
import { frameParts } from "../frame-parts"
import { base } from "../game-version"
import { sourcePath } from "../jobs"
import { report } from "../measure/history"
import { RunChanges } from "../measure/origin"
import { diffRows } from "../review"
import { sandbox } from "../sandbox"

const text = Schema.NonEmptyString
const revision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))
export const cases = Schema.NonEmptyArray(Schema.Struct({
  id: Schema.Union([text, Schema.Int]), job: text, unit: text, symbol: text,
  label: Schema.Literals([1, 2, 3, 4]), checked: Schema.Literal(true),
  split: Schema.Literals(["tune", "held"]), verified: Schema.Boolean,
  quality: Schema.optionalKey(Schema.Struct({
    decision: Schema.Literals(["accept", "review", "reject"]), form: text, verified: Schema.Boolean
  }))
}))
export type Case = typeof cases.Type[number]
const probes = Schema.Struct({
  tried: Schema.Int, compiled: Schema.optionalKey(Schema.Int),
  exact: Schema.Array(Schema.Struct({ label: Schema.String, change: Schema.String, worse: Schema.Number }))
})
// Keep compiler-specific optional fields. tools.checkFinish decodes the check
// itself, exactly as it does for a real submission.
const extra = [Schema.Record(Schema.String, Schema.Unknown)] as const
const snapshot = Schema.Struct({
  job: text, unit: text, symbol: text, source: sourcePath, tests: Schema.Array(text),
  checkedAt: Schema.Int, measuredAt: Schema.Int, patchHash: text, events: Schema.Record(text, Schema.Int),
  check: Schema.StructWithRest(Schema.Struct({
    reason: Schema.String, commit: revision, patch: text, score_before: Schema.Number, score_after: Schema.Literal(100),
    support: Schema.optionalKey(text), source_review: Schema.optionalKey(Schema.Boolean),
    status: Schema.Literal("passed"), parts_measured: Schema.Literal(true), frame_parts: frameParts
  }), extra),
  report: Schema.StructWithRest(Schema.Struct({
    job: text, symbol: text, source: sourcePath, revision, scoreAfter: Schema.Literal(100),
    state: text, stackOnly: Schema.Boolean, frameOnly: Schema.NullOr(Schema.Boolean),
    exactByPlace: Schema.NullOr(Schema.Boolean), orderOnly: Schema.Boolean, wrongSlots: Schema.Array(Schema.Unknown),
    forms: Schema.Array(Schema.Unknown), calls: Schema.Array(Schema.Unknown), alternatives: probes, relocations: probes,
    lineOrigins: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.Int, Schema.Union([revision, Schema.Literal("people")])])))
  }), extra)
})
export type Snapshot = typeof snapshot.Type
const history = Schema.Struct({
  base: report, rows: Schema.Array(Schema.Struct({ rowid: Schema.Int, result: report, files: Schema.Array(text) }))
})
const archive = Schema.Struct({ history, jobs: Schema.Record(text, Schema.Unknown) })
const diff = Schema.Struct({
  function: text, unit: text, source: sourcePath, score: Schema.Number, rows: diffRows, stack_only: Schema.Boolean
})
const staged = Schema.Struct({ tree: revision, first: diff, after: diff })
export type Staged = typeof staged.Type
export class ReplayError extends Data.TaggedError("ReplayError")<{ message: string }>{}
export const sha = (data: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex")
export const file = (name: string) => readFileSync(resolve(import.meta.dir, name), "utf8")

export function loadArchive(raw: string) {
  const { history, jobs } = Schema.decodeUnknownSync(Schema.fromJsonString(archive))(raw)
  if (history.base.revision !== base) throw new Error("Unexpected original game")
  const versions = new Map([[base, { rowid: 0, report: history.base.report }]])
  const changes = new RunChanges()
  for (const { rowid, result, files } of history.rows) {
    if (!result.revision || versions.has(result.revision)) throw new Error("Invalid history revision")
    versions.set(result.revision, { rowid, report: result.report })
    changes.remember(files.map(path => "+++ b/" + path).join("\n"), result)
  }
  return {
    origin: changes.describe.bind(changes),
    get(c: Case) {
      const value = jobs[c.job]
      if (!value) throw new Error("Missing job in archive")
      if (typeof value === "object" && "error" in value) throw new Error(String(value.error))
      const row = Schema.decodeUnknownSync(snapshot)(value)
      const { check, report } = row
      if (row.job !== c.job || row.unit !== c.unit || row.symbol !== c.symbol ||
          report.job !== c.job || report.symbol !== c.symbol || report.source !== row.source)
        throw new Error("Target mismatch. Checked target is " + row.unit + " / " + row.symbol)
      if (sha(check.patch) !== row.patchHash || incomplete(report)) throw new Error("Patch hash or edit report invalid")
      if (!check.frame_parts.length) throw new Error("No frame parts. Both readings are only guaranteed for measured frame edits.")
      const parent = versions.get(check.commit)
      if (!parent || parent.rowid >= row.events.check) throw new Error("Checked parent missing from prior build history")
      return { row, parentReport: parent.report }
    }
  }
}
export type Archive = ReturnType<typeof loadArchive>

export const prepare = Effect.fn("stackEval.prepare")(function* (
  row: Snapshot, parentReport: string, game: string, objects: string, image: string
) {
  // Passing a version scope gives only this disposable builder a writable gc-base.
  const scope = yield* Effect.scope
  return yield* Effect.scoped(Effect.gen(function* () {
    const box = yield* sandbox({ image, game, commandSeconds: 300 }, scope)
    const { commit, patch } = row.check
    // Fetch one ancestry into the copy. No shared object store, later refs,
    // scratch files or host journal are mounted in the inspection sandbox.
    if (commit !== base) yield* Effect.tryPromise(signal => promisify(execFile)("git", [
      "-C", box.dir, "-c", "gc.auto=0", "fetch", "-q", "--no-tags", "--no-write-fetch-head",
      "--no-auto-maintenance", resolve(objects), commit
    ], { timeout: 90_000, signal }))
    const raw = yield* box.exec(["python3", "-IS", "-c", file("prepare.py")], JSON.stringify({
      builder: file("../measure/build.py"), base, parent: commit, report: parentReport,
      patch, revision: row.report.revision, checkedAt: row.checkedAt, measuredAt: row.measuredAt,
      symbol: row.symbol, unit: row.unit
    }))
    const result = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(staged))(raw)
    for (const [seen, score] of [[result.first, row.check.score_before], [result.after, row.check.score_after]] as const)
      if (seen.unit !== row.unit || seen.function !== row.symbol || seen.source !== row.source || seen.score !== score)
        return yield* new ReplayError({ message: "Rebuilt target or score differs from archive" })
    return { dir: box.dir, result }
  }))
})
