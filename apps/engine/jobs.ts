import type { Database } from "bun:sqlite"
import { Effect, Schema } from "effect"
import { basename } from "node:path"
import type { Job } from "./queue"

export const sourcePath = Schema.String.check(Schema.isPattern(/^(?!\/)(?!.*(?:^|\/)\.{1,2}\/)(?!.*\/\/).+\S$/))
const job = {
  source: sourcePath,
  symbol: Schema.NonEmptyString, unit: Schema.NonEmptyString,
  budget_minutes: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0)))
}
export const jobs = Schema.NonEmptyArray(Schema.Struct(job))
const signedText = Schema.String.check(Schema.isPattern(/\S/))
const approval = Schema.Struct({
  by: signedText, words: signedText,
  rows: Schema.NonEmptyArray(Schema.Struct({
    unit: signedText, function: signedText, change: Schema.Literal("frame"),
    to: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))
  })).check(Schema.makeFilter(rows => new Set(rows.map(r => JSON.stringify([r.unit, r.function]))).size === rows.length ||
    "List each allowed function only once."))
})
export type Approval = typeof approval.Type

const score = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))
const takeout = Schema.Struct({
  by: Schema.Literal("audit"), reason: signedText,
  rows: Schema.Array(Schema.Struct({ unit: signedText, function: signedText, from: score, to: score }))
    .check(Schema.makeFilter(rows => rows.every(r => r.from > r.to) &&
      new Set(rows.map(r => JSON.stringify([r.unit, r.function]))).size === rows.length ||
      "Name each audit loss once with a lower final score."))
})
export type Takeout = typeof takeout.Type

// Only the CLI import grants this exception, for exactly its own patch.
export function importTakeout(db: Database, job: string, patch: string, claim: string) {
  const row = db.query<{ patch: string; permit: string | null }, [string]>(
    "SELECT data->>'$.patch' patch,data->>'$.takeout' permit FROM event WHERE job=? AND kind='import' ORDER BY rowid LIMIT 1").get(job)
  if (!row?.permit || row.patch !== patch || row.permit !== claim) throw new Error("Missing or inconsistent audit import")
  return Schema.decodeUnknownSync(Schema.fromJsonString(takeout))(row.permit)
}

// The job result is a claim. Only the engine's original import event grants permission.
// A settlement has no saved check yet and can only reuse that same event.
export function importApproval(db: Database, job: string, claim?: string | null): Approval | undefined {
  if (claim === null) return
  const original = db.query<{ permit: string | null }, [string]>(
    "SELECT data->>'$.allow' permit FROM event WHERE job=? AND kind='import' ORDER BY rowid LIMIT 1").get(job)?.permit
  if (!original || (claim !== undefined && claim !== original)) return
  return Schema.decodeUnknownSync(Schema.fromJsonString(approval))(original)
}

export const imports = Schema.NonEmptyArray(Schema.Struct({
  ...job, patch: Schema.NonEmptyString, note: Schema.String,
  allow: Schema.optionalKey(approval), takeout: Schema.optionalKey(takeout),
  repair: Schema.optionalKey(Schema.Boolean), code_right: Schema.optionalKey(Schema.Boolean), code_gain: Schema.optionalKey(Schema.Boolean),
  fact: Schema.optionalKey(signedText.check(Schema.isPattern(/^(?!--)[^\0\r\n]+$/), Schema.isMaxCodePoints(500))),
  support: Schema.optionalKey(Schema.String.check(Schema.isPattern(/\S/), Schema.isPattern(/^[^\0]*$/), Schema.isMaxCodePoints(1500)))
}).check(
  Schema.makeFilter(row => !row.fact || !!row.support || "A named fact needs support explaining what it shows."),
  Schema.makeFilter(row => !row.code_gain || !(row.repair || row.code_right || row.allow || row.takeout) ||
    "A code gain cannot be a repair, code right, an approved loss or an audit removal."),
  Schema.makeFilter(row => !row.takeout || !(row.allow || row.code_right || row.repair || row.support) ||
    "An audit removal cannot also request approval, code right, repair or support."),
  Schema.makeFilter(row => !row.allow || !row.code_right || "Code right cannot allow a fall."),
  Schema.makeFilter(row => !row.repair || !row.code_right || "Choose either code_right or repair."),
  Schema.makeFilter(row => !row.repair || !!row.support || "A shared repair import needs support.")
))

const functions = Schema.Array(Schema.Struct({
  symbol: Schema.NonEmptyString, unit: Schema.NonEmptyString, score: Schema.Number,
  source: Schema.optionalKey(Schema.String), cls: Schema.optionalKey(Schema.String),
  stack_only: Schema.optionalKey(Schema.Boolean)
}))
export const project = Schema.Struct({
  units: Schema.Array(Schema.Struct({
    name: Schema.String, metadata: Schema.optionalKey(Schema.Struct({ source_path: Schema.optionalKey(Schema.NullOr(Schema.String)) }))
  }))
})

export function pick(open: typeof functions.Type, sources: Map<string, string>, count: number, min: number, max: number) {
  const files = new Set<string>()
  const selected: Job[] = []
  for (const f of open) {
    if (f.score < min || f.score > max || f.score >= 100) continue
    const source = f.source ?? sources.get(f.unit)
    if (!source || files.has(source)) continue
    files.add(source)
    selected.push({ source, symbol: f.symbol, unit: f.unit })
    if (selected.length === count) break
  }
  return selected
}

export const readJson = (path: string) => Effect.tryPromise(() => Bun.file(path).json())
export const importJobs = Effect.fn("engine.importJobs")(function* (file: string, game: string) {
  const rows = yield* Schema.decodeUnknownEffect(imports)(yield* readJson(file))
  const sources = new Map<string, string>()
  if (rows.some(r => r.repair)) {
    const index = yield* Schema.decodeUnknownEffect(project)(yield* readJson(`${game}/objdiff.json`))
    for (const u of index.units) if (u.metadata?.source_path) sources.set(u.name, u.metadata.source_path)
  }
  return yield* Effect.forEach(rows, ({ patch, note, support, fact, repair, code_right, code_gain, allow, takeout, ...target }) => Effect.gen(function* () {
    const source = repair ? sources.get(target.unit) : target.source
    if (!source || (source !== target.source && !patch.split("\n").includes("+++ b/" + target.source)))
      return yield* Effect.fail(new Error("A shared repair needs its target source or one of the edited files"))
    return { ...target, source, imported: { patch, note, ...(fact && { fact }), ...(takeout && { takeout }), ...(allow && { allow }),
      ...(repair && { repair }), ...(code_right && { code_right }), ...(code_gain && { code_gain }), ...(support && { support }), from: basename(file) } }
  }))
})
export const writeJson = (path: string, data: unknown) =>
  Effect.tryPromise(() => Bun.write(path, JSON.stringify(data, null, 2) + "\n"))

export const selectJobs = Effect.fn("engine.jobs")(function* (
  path: string, game: string, count: number, min: number, max: number
) {
  const open = yield* Schema.decodeUnknownEffect(functions)(yield* readJson(path))
  const sources = new Map<string, string>()
  if (open.some(f => !f.source)) {
    const index = yield* Schema.decodeUnknownEffect(project)(yield* readJson(`${game}/objdiff.json`))
    for (const u of index.units) if (u.metadata?.source_path) sources.set(u.name, u.metadata.source_path)
  }
  return pick(open, sources, count, min, max)
})
