import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { Effect, Schema } from "effect"
import type { Job } from "./queue"
import { sandbox } from "./sandbox"
import type { Journal } from "./store"
import type { Check } from "./tools"
import { differentFalls } from "./repair"

// The standalone tool compares a commit to its parent. Make that pair in a
// disposable local copy of the pinned base, without moving even the copy's HEAD.
const candidate = `import json, subprocess, sys
r = json.load(sys.stdin)
def git(*args, data=None):
    return subprocess.check_output(["git", *args], input=data).decode().strip()
base = git("rev-parse", "HEAD")
if r.pop("commit", base) != base:
    sys.exit("Wrong base")
git("read-tree", base)
git("apply", "--cached", "-", data=r.pop("patch").encode())
r["rev"] = git("commit-tree", git("write-tree"), "-p", base, "-m", "Review candidate")
print(json.dumps(r))`

const extra = [Schema.Record(Schema.String, Schema.Unknown)] as const
const probes = Schema.StructWithRest(Schema.Struct({
  tried: Schema.Number, compiled: Schema.optionalKey(Schema.Number),
  exact: Schema.Array(Schema.StructWithRest(Schema.Struct({
    label: Schema.String, change: Schema.String, worse: Schema.Number
  }), extra))
}), extra)
const report = Schema.StructWithRest(Schema.Struct({
  job: Schema.String, source: Schema.String, symbol: Schema.String, revision: Schema.String, scoreAfter: Schema.Number,
  state: Schema.String, stackOnly: Schema.Boolean, frameOnly: Schema.NullOr(Schema.Boolean),
  exactByPlace: Schema.NullOr(Schema.Boolean), orderOnly: Schema.Boolean,
  wrongSlots: Schema.Array(Schema.Unknown), forms: Schema.Array(Schema.Unknown), calls: Schema.Array(Schema.Unknown),
  alternatives: probes, relocations: probes
}), extra)

// Keep the full measurements in the journal. Only this projection is model-facing.
export function forJudge(r: typeof report.Type) {
  const hits = ({ tried, compiled, exact }: typeof probes.Type) => {
    const examples = exact.filter(e => e.change.length <= 400).slice(0, 3)
      .map(({ label, change, worse }) => ({ label, change, worse }))
    return { tried, compiled, matches: exact.length, omitted: exact.length - examples.length, examples }
  }
  const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x)
  const measured = record(r.edits) ? r.edits : {}
  const rows = Array.isArray(measured.rows) ? measured.rows.filter(record) : []
  const stack = (x: Record<string, unknown>) => x.without === "stack only" || x.target === "stack only"
  const edits = { complete: measured.complete === true, omitted: Math.max(0, rows.length - 12),
    rows: [...rows.filter(stack), ...rows.filter(x => !stack(x))].slice(0, 12) }
  // Never use counts from a worker's tree, even when reading an older journal.
  const forms = r.forms.filter(record).slice(0, 12).map(({ form, added, removed, owner, people, peopleAny, onlyThisRun }) =>
    ({ form, added, removed, owner, people, peopleAny, onlyThisRun }))
  const calls = r.calls.filter(record).slice(0, 8).map(({ candidates, ...call }) => call)
  return { guide: {
      edits: "What goes wrong when only this edit is taken away.",
      people: "Count in code that people finished before this run.",
      onlyThisRun: "Our workers made this form in this run. It gives no independent support."
    },
    state: r.state, stackOnly: r.stackOnly, frameOnly: r.frameOnly, exactByPlace: r.exactByPlace,
    wrongSlots: r.wrongSlots.slice(0, 8), orderOnly: r.orderOnly, forms, edits,
    ...(r.scoreAfter < 100 && { scoreAfter: r.scoreAfter, nearer: r.nearer, farther: r.farther }),
    calls, alternatives: hits(r.alternatives), relocations: hits(r.relocations) }
}
// Scorer facts are independent of the optional evidence kit. Keep entire
// messages, including any file, line, and count at the end of a warning.
export function checkFacts(check: Pick<Check, "warnings" | "evidence" | "falls">) {
  function take(items: readonly string[]) {
    let left = 2400
    const kept: string[] = []
    for (const item of items) {
      const size = JSON.stringify(item).length
      if (size > left) continue
      kept.push(item)
      left -= size
      if (kept.length === 12) break
    }
    return kept
  }
  const warnings = check.warnings && take(check.warnings)
  const evidence = check.evidence && take(check.evidence)
  const warningsOmitted = check.warnings && warnings && check.warnings.length - warnings.length
  const evidenceOmitted = check.evidence && evidence && check.evidence.length - evidence.length
  return { ...(warnings && { warnings }), ...(evidence && { evidence }), ...(check.falls && { falls: check.falls }),
    ...(warningsOmitted && { warningsOmitted }), ...(evidenceOmitted && { evidenceOmitted }) }
}
export type Facts = Partial<ReturnType<typeof forJudge>> & ReturnType<typeof checkFacts>

export const measureFacts = Effect.fn("engine.measureFacts")(function* (
  job: Job, id: string, journal: Journal, image: string, game: string, kit: string, patch: string, commit?: string, score = 100,
  falls: Check["falls"] = []
) {
  const dir = resolve(kit)
  let stage = "installation"
  const measure = Effect.gen(function* () {
    if (!existsSync(resolve(dir, "facts.py")) || !existsSync(resolve(dir, "gc"))) return
    stage = "sandbox"
    const box = yield* sandbox({ image, game, profile: { facts: dir }, cpus: 1, commandSeconds: 110 })
    stage = "candidate"
    const request = yield* box.exec(["python3", "-IS", "-c", candidate],
      JSON.stringify({ id, symbol: job.symbol, unit: job.unit, source: job.source, commit, patch, ...(score < 100 && { repair: true }) }), 10)
    stage = "measurement"
    const raw = yield* box.exec(["nice", "-n", "19", "python3", "-B", "/facts/facts.py"], request)
    stage = "report"
    const r = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(report))(raw)
    if (r.job !== id || r.symbol !== job.symbol || r.source !== job.source || r.revision !== JSON.parse(request).rev) return
    if (r.scoreAfter !== score) return
    if (score < 100 && (!Array.isArray(r.nearer) || !Array.isArray(r.farther))) return
    return r
  }).pipe(Effect.scoped, Effect.timeout(120000), Effect.catchCause(() => Effect.succeed(undefined)))
  for (let attempt = 1; attempt <= 2; attempt++) {
    const start = Date.now()
    const measured = yield* measure
    const timing = { commit, ms: Date.now() - start }
    const differences = score < 100 && measured && Array.isArray(measured.farther)
      ? differentFalls(falls, measured.farther, true) : []
    if (differences.length) {
      journal.event(id, "facts", { ...timing, failed: "falls", incomplete: true, differences, attempt })
      continue
    }
    journal.event(id, "facts", { ...timing, ...(measured ? { report: measured } : { failed: stage }) })
    return measured && forJudge(measured)
  }
})
