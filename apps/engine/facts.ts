import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { Effect, Schema } from "effect"
import type { Job } from "./queue"
import { sandbox } from "./sandbox"
import type { Journal } from "./store"
import type { Check } from "./tools"
import { precedentGuide } from "./review"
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
const origins = Schema.Array(Schema.Tuple([Schema.Int, Schema.Union([
  Schema.Literal("people"), Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))
])]))
const report = Schema.StructWithRest(Schema.Struct({
  lineOrigins: Schema.optionalKey(origins),
  job: Schema.String, source: Schema.String, symbol: Schema.String, revision: Schema.String, scoreAfter: Schema.Number,
  state: Schema.String, stackOnly: Schema.Boolean, frameOnly: Schema.NullOr(Schema.Boolean),
  exactByPlace: Schema.NullOr(Schema.Boolean), orderOnly: Schema.Boolean,
  wrongSlots: Schema.Array(Schema.Unknown), forms: Schema.Array(Schema.Unknown), calls: Schema.Array(Schema.Unknown),
  alternatives: probes, relocations: probes
}), extra)

export type Report = typeof report.Type
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x)
// A missing or malformed optional search must leave the measured edit intact.
const form = {
  form: Schema.String, receiver: Schema.Literals(["self", "other", "qualified", "free", "statement"]),
  access: Schema.Literals(["read", "write"]), operation: Schema.String, useCount: Schema.NullOr(Schema.Int)
}
const precedent = Schema.Struct({
  ...form, file: Schema.String, line: Schema.Int, function: Schema.String, percent: Schema.Literal(100),
  start: Schema.Int, source: Schema.String
})
const search = Schema.Struct({
  revision: Schema.optionalKey(Schema.String), unavailable: Schema.optionalKey(Schema.String),
  queries: Schema.optionalKey(Schema.Array(Schema.Struct({
    ...form, finished: Schema.Int, unfinished: Schema.Int, unscored: Schema.Int,
    useMatch: Schema.optionalKey(Schema.Literal("multiple"))
  })))
})
const validExamples = Schema.is(Schema.Array(precedent).check(Schema.isMaxLength(5)))
const validSearch = Schema.is(search)
export type EditRow = Record<string, unknown> & {
  precedents?: readonly (typeof precedent.Type)[]
  searched?: typeof search.Type
}
function checkedRow(row: Record<string, unknown>): EditRow {
  if (!("precedents" in row || "searched" in row)) return row
  const { precedents, searched, ...edit } = row
  if (!validExamples(precedents) || !validSearch(searched)) return edit
  return { ...edit, precedents, searched }
}
const others = (x: Record<string, unknown>) => Array.isArray(x.others) ? x.others.filter(record) : []
const stack = (x: Record<string, unknown>) => x.without === "stack only" || x.target === "stack only" ||
  others(x).some(o => o.without === "stack only")
const priority = (x: Record<string, unknown>) => x.clearFake ? 0 : x.side || x.dead ? 1 : stack(x) ? 2 : 3
function editRows(r: Report) {
  return record(r.edits) && Array.isArray(r.edits.rows) ? r.edits.rows.filter(record).map(checkedRow) : []
}

// A partial removal test can expose a frame dependency that the compiler
// did not isolate. Check all rows, including those outside the prompt window.
export function frameCoverageGap(impact: ReturnType<typeof impactRows>) {
  const gap = impact.gaps.find(g => {
    const row = impact.edits[g.edit]
    if (!stack(row)) return false
    if (!g.complete) return true
    if (!g.unmeasuredUsers) return false
    // A shared header may have unmeasured callers even when its removal
    // test completed. A matching compiler part still needs both citations.
    // Never let one location stand for a group of dependent edits.
    if (row.group || !Array.isArray(g.lines) || g.lines.length !== 2 || g.lines[0] !== g.lines[1]) return true
    const [line] = g.lines
    return !impact.frame_parts.some(part => part.file === g.file && part.line === line)
  })
  if (gap) return "Incomplete stack measurement at " + location(impact.edits[gap.edit], gap.file) + "."
}

function invented(row: Record<string, unknown>) {
  const made = Array.isArray(row.made) ? row.made.filter(record) : []
  return made.flatMap(x => x.map === false && typeof x.form === "string" ? [x.form] : [])
}

// A form can be unnecessary in one caller and change instructions in another.
// Keep the source order, including measurements beyond the detailed rows.
function formSites(rows: Record<string, unknown>[], source: string) {
  type Sites = { dead: string[]; registers?: string[]; instructions?: string[] }
  const sites = new Map<string, Sites>()
  for (const row of rows) {
    const effects = others(row).filter(o => o.helps !== false).map(o => o.without)
    if (row.helps !== false) effects.push(row.target ?? row.without)
    const effect = row.dead ? "dead" : effects.includes("instructions") ? "instructions"
      : effects.includes("registers") ? "registers" : undefined
    if (!effect) continue
    const line = Array.isArray(row.lines) ? row.lines[0] : "?"
    const site = `${row.file ?? source}:${line}${row.group ? " (group)" : ""}`
    for (const form of invented(row)) {
      const item: Sites = sites.get(form) ?? { dead: [] }
      const places = item[effect] ??= []
      if (!places.includes(site)) places.push(site)
      sites.set(form, item)
    }
  }
  return Object.fromEntries([...sites].filter(([, item]) => item.dead.length))
}

function localWarnings(row: Record<string, unknown>, symbol: string) {
  if (!Array.isArray(row.oneUseLocal) || !stack(row)) return []
  const rest = others(row)
  const target = (row.target ?? row.without) === "stack only"
  const all = target && rest.every(o => o.without === "stack only") &&
    !row.unmeasuredUsers && Number(row.othersCount ?? rest.length) === rest.length
  const affected = rest.flatMap(o => o.without === "stack only" && typeof o.function === "string" ? [o.function] : [])
  if (target) affected.unshift(symbol)
  if (!affected.length) return []
  const where = all ? "" : " in " + affected.join(", ")
  return row.oneUseLocal.filter(name => typeof name === "string")
    .map(name => `${name} is read once, and without it only the stack differs${where}.`)
}

function location(row: Record<string, unknown>, fallback: string) {
  return typeof row.file === "string" && Array.isArray(row.lines)
    ? row.file + ":" + [...new Set(row.lines)].join("-") : String(row.file ?? fallback)
}

// The facts kit can undo a call but fail to compile without its declaration.
// gc tests the smallest compilable units and keeps separable edits independent.
export function unsupportedEdits(report: Report | undefined, parts: Check["parts"]): string[] {
  const edits = report?.edits
  const reasons: string[] = []
  if (!record(edits) || edits.complete !== true || !Array.isArray(edits.rows) || !edits.rows.length ||
      edits.rows.some(row => !record(row) || row.complete !== true || row.unmeasuredUsers) || !parts?.length)
    reasons.push("Publishing partial code needs a complete measurement of the patch and each compilable part.")
  for (const part of parts ?? []) {
    if (part.effect === "code" && part.proves.length) continue
    reasons.push(`Remove the edit at ${part.file}:${part.line} and check again. This part shows no proven code benefit (${part.effect}).\n${part.hunk}`)
  }
  return reasons
}

function editSummary(r: Report, row: Record<string, unknown>) {
  const affected = others(row)
  const names = Array.isArray(row.enclosing) ? row.enclosing : []
  const owner = names[0] ?? affected[0]?.function ?? (row.side ? "outside target" : r.symbol)
  const count = names.length || Number(row.othersCount ?? 0)
  const target = row.target ?? row.without
  const describe = (effect: unknown, helps: unknown) => helps === false ? `${effect} (nearer without this edit)` : effect
  const effects = new Set(affected.map(x => describe(x.without, x.helps)))
  if (!effects.size || target !== "nothing changes") effects.add(describe(target, row.helps))
  const flags = [row.side && "side", row.clearFake && "clearFake", row.dead && "dead"].filter(Boolean)
  return [location(row, r.source), String(owner) + (count > 1 ? " +" + (count - 1) : ""),
    [...effects].join(", "), ...flags].join(" | ")
}

// Confirm placement claims from the worker in a clean checkout before review.
export function byPlace(evidence?: readonly string[]) {
  return evidence?.some(line =>
    /^Shared by many functions: \d+ of \d+ functions with a wrong place come right by place\b/.test(line) ||
    /^\d+ edits? puts? \d+ wrong places of .+ right at once \(/.test(line))
}

export function incomplete(r: Report) {
  if (!record(r.edits)) return "missing edit report"
  const { rows, complete, reason } = r.edits
  if (complete === true && Array.isArray(rows) && rows.length && rows.every(record)) return
  return typeof reason === "string" && reason ? reason : Array.isArray(rows) && rows.length ? "incomplete report" : "empty edit report"
}

// The initial prompt and the paged view must use the same trusted fields.
// Never use counts from a worker's tree, even when reading an older journal.
function details(r: Report) {
  const rows = editRows(r)
  const warnings = [...new Set(rows.flatMap(row => localWarnings(row, r.symbol)))]
  const forms = r.forms.filter(record).map(({ form, added, removed, owner, people, peopleAny, onlyThisRun }) =>
    ({ form, added, removed, owner, people, peopleAny, onlyThisRun }))
  const calls = r.calls.filter(record).map(({ candidates, ...call }) => call)
  return { edits: rows, editWarnings: warnings, forms, calls }
}

export function impactRows(r: Report, check: Check) {
  const detail = details(r)
  const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : []
  const files = new Set(list(check.files).filter(f => typeof f === "string"))
  const users = [], gaps = []
  for (const [edit, row] of detail.edits.entries()) {
    const file = typeof row.file === "string" ? row.file : r.source
    if (typeof row.file === "string" || !Array.isArray(check.files)) files.add(file)
    const named = others(row)
    for (const user of named) users.push({ edit, file, user })
    const omitted = typeof row.othersCount === "number" ? Math.max(0, row.othersCount - named.length) : undefined
    if (omitted || row.unmeasuredUsers || row.complete !== true)
      gaps.push({ edit, file, lines: row.lines, complete: row.complete === true, omitted, unmeasuredUsers: row.unmeasuredUsers })
  }
  const hits = (probe: typeof probes.Type) => probe.exact.map(({ label, change, worse }) => ({ label, change, worse }))
  return {
    ...detail, files: [...files], users, gaps,
    better: list(check.better), worse: list(check.worse), falls: check.falls ?? [],
    warnings: check.warnings ?? [], evidence: check.evidence ?? [], reasons: check.reasons,
    parts: check.parts ?? [], frame_parts: check.frame_parts ?? [], sizes: list(check.sizes), values: list(check.values),
    map_errors: list(check.map_errors), wrongSlots: r.wrongSlots,
    nearer: list(r.nearer), farther: list(r.farther), alternatives: hits(r.alternatives), relocations: hits(r.relocations)
  }
}

export function forJudge(r: Report, detail = details(r)) {
  const hits = ({ tried, compiled, exact }: typeof probes.Type) => {
    const examples = exact.filter(e => e.change.length <= 400).slice(0, 3)
      .map(({ label, change, worse }) => ({ label, change, worse }))
    return { tried, compiled, matches: exact.length, omitted: exact.length - examples.length, examples }
  }
  const measured = record(r.edits) ? r.edits : {}
  // Keep the impact index in source order when prioritizing the prompt.
  const rows = [...detail.edits]
  const hasDirection = rows.some(row => typeof row.helps === "boolean" || others(row).some(o => typeof o.helps === "boolean"))
  const sites = formSites(rows, r.source)
  const warnings = detail.editWarnings.slice(0, 12)
  rows.sort((a, b) => priority(a) - priority(b))
  const summaries = rows.slice(12).sort((a, b) => Number(stack(b)) - Number(stack(a))).map(x => editSummary(r, x))
  const edits = { complete: rows.length > 0 && measured.complete === true, omitted: summaries.length, rows: rows.slice(0, 12),
    ...(warnings.length && { warnings }), ...(summaries.length && { summaries }), ...(Object.keys(sites).length && { sites }) }
  const forms = detail.forms.slice(0, 12)
  const calls = detail.calls.slice(0, 8)
  return { ...(r.lineOrigins?.length && { lineOrigins: r.lineOrigins }), guide: {
      edits: "What goes wrong when only this edit is taken away.",
      ...(edits.rows.some(row => Array.isArray(row.precedents)) && {
        precedents: precedentGuide
      }),
      made: "Functions missing from this owner's original source. map means the linker names the function.",
      others: "Up to 12 affected functions, worst first. othersCount includes those omitted.",
      ...(hasDirection && { helps: "When helps is false, the function is nearer to the original without this edit. That result is no support for the edit." }),
      side: "The edit lies outside the target or leaves it unchanged. Judge it where it occurs.",
      dead: "No change was detected in the measured functions without this edit. That alone is no fake. Check coverage and source intent.",
      unmeasuredUsers: "Some users of this header were outside the measurement.",
      oneUseLocal: "A new local read once. This alone proves nothing.",
      people: "Count in code that people finished before this run.",
      onlyThisRun: "Our workers made this form in this run. It gives no independent support."
    },
    state: r.state, stackOnly: r.stackOnly, frameOnly: r.frameOnly, exactByPlace: r.exactByPlace,
    wrongSlots: r.wrongSlots.slice(0, 8), orderOnly: r.orderOnly, forms, edits,
    ...(r.scoreAfter < 100 && { scoreAfter: r.scoreAfter, nearer: r.nearer, farther: r.farther }),
    calls, alternatives: hits(r.alternatives), relocations: hits(r.relocations) }
}
// Scorer facts are independent of the evidence kit. Keep entire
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

const affectedRows = Schema.Array(Schema.Struct({
  unit: Schema.NonEmptyString, function: Schema.NonEmptyString, from: Schema.Number, to: Schema.Number
}))

export const measureFacts = Effect.fn("engine.measureFacts")(function* (
  job: Job, id: string, journal: Journal, image: string, game: string, kit: string, check: Check, commit?: string
) {
  const { patch, score_after: score, falls } = check
  if (score === null) return
  const dir = resolve(kit)
  let stage = "installation"
  const measure = (attempt: number) => Effect.gen(function* () {
    stage = "installation"
    if (!existsSync(resolve(dir, "facts.py")) || !existsSync(resolve(dir, "gc"))) return
    // The scorer moves allowed declines out of worse. The kit needs all users
    // of a shared inline, even when the target itself is now exact.
    stage = "affected functions"
    const affected = yield* Schema.decodeUnknownEffect(affectedRows)([check.better ?? [], check.worse ?? [], falls ?? []].flat())
    stage = "sandbox"
    const box = yield* sandbox({ image, game, profile: { facts: dir }, cpus: 1, commandSeconds: 300 })
    stage = "candidate"
    const request = yield* box.exec(["python3", "-IS", "-c", candidate],
      JSON.stringify({ id, attempt, symbol: job.symbol, unit: job.unit, source: job.source, commit, patch, affected,
        ...(score < 100 && { repair: true }) }), 10)
    stage = "measurement"
    const raw = yield* box.exec(["python3", "-B", "/facts/facts.py"], request)
    stage = "report"
    const r = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(report))(raw)
    if (r.job !== id || r.symbol !== job.symbol || r.source !== job.source || r.revision !== JSON.parse(request).rev) return
    if (r.scoreAfter !== score) { stage = "score mismatch"; return }
    if (score < 100 && !Array.isArray(r.nearer)) return
    // Compare in the pinned facts sandbox. A missing parser or a large
    // patch must not invalidate the compiler evidence already collected.
    const lineOrigins = yield* Effect.gen(function* () {
      const script = yield* Effect.tryPromise(() => Bun.file(import.meta.dir + "/measure/lines.py").text())
      const rev = JSON.parse(request).rev
      const rows = yield* box.exec(["python3", "-IS", "-c", script],
        JSON.stringify({ base: rev + "^", rev, patch }), 0.8)
      return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(origins))(rows)
    }).pipe(Effect.orElseSucceed(() => []))
    return lineOrigins.length ? { ...r, lineOrigins } : r
  }).pipe(Effect.scoped, Effect.timeout(330000), Effect.tapError(error => Effect.sync(() => {
    if (error._tag === "TimeoutError" || (error._tag === "SandboxError" && (error.cause as { code?: number })?.code === 124))
      stage = "timeout"
    else if (error._tag === "SandboxError") {
      const code = (error.cause as { code?: number })?.code
      if (typeof code === "number") stage += " (exit " + code + ")"
    }
  })), Effect.catchCause(() => Effect.succeed(undefined)))
  for (let attempt = 1; attempt <= 2; attempt++) {
    const start = Date.now()
    const measured = yield* measure(attempt)
    const timing = { commit, ms: Date.now() - start }
    const differences = score < 100 && measured
      ? Array.isArray(measured.farther) ? differentFalls(falls, measured.farther, true) : ["missing farther"]
      : []
    const failed = !measured ? stage : differences.length ? "falls" : incomplete(measured)
    if (!failed && measured) {
      journal.event(id, "facts", { ...timing, attempt, report: measured })
      return measured
    }
    journal.event(id, "facts", { ...timing, failed, attempt, incomplete: true,
      ...(differences.length && { differences }), ...(measured && { report: measured }) })
    if (attempt === 2) return { failed: differences.length ? "inconsistent falls: " + differences.join(", ") : failed ?? stage }
  }
})
