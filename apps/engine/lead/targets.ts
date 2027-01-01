import type { Database } from "bun:sqlite"
import { Type as T, type Static } from "typebox"
import { efforts, parseLanes, type Effort } from "../model"
import { type Catalog, key } from "./report"

export const text = T.String({ minLength: 1, maxLength: 1000, pattern: "\\S" })
export const note = T.String({ minLength: 1, maxLength: 3000, pattern: "\\S" })
const score = T.Number({ minimum: 0, maximum: 100 })
export const effort = T.Union(efforts.map(level => T.Literal(level)))
export const filter = T.Object({
  tried: T.Optional(T.Union([T.Literal("never"), T.Literal("before"), T.Literal("nudged")])),
  file: T.Optional(text), min: T.Optional(score), max: T.Optional(score),
  min_wrong: T.Optional(T.Number({ minimum: 0 })),
  sort: T.Optional(T.Union([T.Literal("hardest"), T.Literal("nearest"), T.Literal("smallest"), T.Literal("largest")]))
}, { additionalProperties: false })
export const names = T.Array(T.Union([text, T.Object({ unit: text, symbol: text }, { additionalProperties: false })]),
  { minItems: 1, maxItems: 128 })
type Filter = Static<typeof filter>
type Names = Static<typeof names>
type Attempt = { effort: Effort | null; symbol: string; unit: string; id: string; status: string; best: number | null; nudged: number; note: string | null }
type History = { highestEffort: Effort | null; attempts: number; best: number | null; nudged: boolean; lastJob: string; status: string; notes: Set<string> }
const normalize = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase()

function available(db: Database, catalog: Catalog, f: Filter) {
  if ((f.min ?? 0) > (f.max ?? 100)) throw new Error("Set min no higher than max.")
  const blocked = new Set(db.query<{ unit: string; symbol: string }, []>(
    "SELECT unit,symbol FROM lead_target WHERE state IN ('waiting','active')").all().map(key))
  const history = new Map<string, History>()
  for (const row of db.query<Attempt, []>(`SELECT j.symbol,a.unit,j.id,j.status,a.best,a.nudged,a.note,
      (SELECT data->>'$.thinking' FROM event WHERE job=j.id AND kind='model' LIMIT 1) effort
    FROM job j JOIN lead_attempt a ON a.job=j.id ORDER BY j.rowid`).all()) {
    const id = key(row)
    if (row.status === "running" || row.status === "held") blocked.add(id)
    const h = history.get(id) ?? { highestEffort: null, attempts: 0, best: null, nudged: false, notes: new Set<string>(), lastJob: "", status: "" }
    if (row.effort && (!h.highestEffort || efforts.indexOf(row.effort) > efforts.indexOf(h.highestEffort)))
      h.highestEffort = row.effort
    h.attempts++
    h.lastJob = row.id
    h.status = row.status
    h.nudged ||= !!row.nudged
    if (row.note) h.notes.add(normalize(row.note))
    if (row.best !== null && (h.best === null || row.best > h.best)) h.best = row.best
    history.set(id, h)
  }
  const rows = []
  for (const [id, t] of catalog.targets) {
    if (blocked.has(id) || t.score < (f.min ?? 0) || t.score > (f.max ?? 100) ||
        (f.file && !t.source.includes(f.file)) || !catalog.open(t)) continue
    const h = history.get(id)
    if (f.tried === "never" && h || f.tried === "before" && !h || f.tried === "nudged" && !h?.nudged) continue
    const wrong = Math.round(t.size * (100 - t.score) / 40) / 10
    if (wrong >= (f.min_wrong ?? 0)) rows.push({ ...t, wrong, history: h })
  }
  return rows.sort((a, b) => (f.sort === "hardest" ? b.wrong - a.wrong :
    f.sort === "smallest" ? a.size - b.size : f.sort === "largest" ? b.size - a.size :
    b.score - a.score) || a.unit.localeCompare(b.unit) || a.symbol.localeCompare(b.symbol))
}

export function open(db: Database, catalog: Catalog, f: Filter, offset: number, limit: number) {
  catalog.refresh()
  const rows = available(db, catalog, f)
  const idea = db.query<{ idea: string; score: number | null }, [string]>(
    "SELECT substr(idea,1,120) idea,score FROM test WHERE job=? ORDER BY rowid DESC LIMIT 1")
  const saved = db.query<{ score: number | null }, [string, string]>(`
    SELECT max(j.result->>'$.check.score_after') score FROM job j JOIN lead_attempt a ON a.job=j.id
    WHERE j.symbol=? AND a.unit=? AND j.result->>'$.check.status'='passed'`)
  // The IN clause uses lead_detail. Read one check payload per target on this page.
  const lastCheck = db.query<{ errors: number | null }, [string, string]>(`
    SELECT data->>'$.code_errors_after' errors FROM event WHERE rowid=(
      SELECT max((SELECT rowid FROM event WHERE job=j.id AND kind IN ('check','review','integration')
        AND kind='check' ORDER BY rowid DESC LIMIT 1))
      FROM job j JOIN lead_attempt a ON a.job=j.id WHERE j.symbol=? AND a.unit=?)`)
  return { total: rows.length, next: offset + limit < rows.length ? offset + limit : null,
    targets: rows.slice(offset, offset + limit).map(({ history: h, ...t }) => ({ ...t, highestEffort: h?.highestEffort ?? null, attempts: h?.attempts ?? 0,
      code_errors: h ? lastCheck.get(t.symbol, t.unit)?.errors ?? null : null,
      ...(h && { lastJob: h.lastJob, status: h.status, lastTry: idea.get(h.lastJob), bestTest: h.best,
        bestSaved: saved.get(t.symbol, t.unit)?.score, nudged: h.nudged }) })) }
}

function resolveNames<T extends { unit: string; symbol: string }>(rows: T[], names: Names) {
  const selected = new Map<string, T>()
  for (const name of names) {
    const matches = rows.filter(r => typeof name === "string" ? name === r.symbol : key(name) === key(r))
    if (matches.length > 1) throw new Error("This symbol occurs in several units. Supply {unit,symbol} for each name.")
    if (matches[0]) selected.set(key(matches[0]), matches[0])
  }
  return [...selected.values()]
}

export function add(db: Database, catalog: Catalog, args: {
  names?: Names; filter?: Filter; count?: number; note?: string; budget_minutes?: number; effort?: Effort; model?: string
}) {
  const { names, filter, count, budget_minutes, note } = args
  if (names ? filter || count : !filter || !count) throw new Error("Give names or give filter and count.")
  catalog.refresh()
  // Two leads selecting by the same filter must see each other's reservations.
  return db.transaction(() => {
    const settings = db.query<{ model: string | null; thinking: Effort | null; lanes: string | null }, []>(
      "SELECT model,thinking,lanes FROM lead_settings").get()!
    const lanes = settings.lanes ? parseLanes(settings.lanes) : undefined
    const lane = args.model ? lanes?.find(candidate => candidate.model === args.model) : undefined
    if (args.model && lanes && !lane) throw new Error(`Worker model ${args.model} is not configured in a lane.`)
    const selectedModel = args.model ?? null
    const level = args.effort ?? lane?.effort ?? settings.thinking ?? "high"
    if (level === "max" && (selectedModel ?? settings.model)?.startsWith("gpt-"))
      throw new Error("Codex workers cannot use max effort. Choose xhigh or lower.")
    const rows = available(db, catalog, filter ?? {})
    const selected = names ? resolveNames(rows, names) : rows
    const eligible = selected.filter(({ history }) => !history ||
      (history.highestEffort && efforts.indexOf(level) > efforts.indexOf(history.highestEffort)) ||
      (note && !history.notes.has(normalize(note))))
    if ((names && eligible.length !== selected.length) || (selected.length && !eligible.length))
      throw new Error("A second try needs a new note or higher effort than every earlier try.")
    const insert = db.query("INSERT INTO lead_target(unit,symbol,source,note,budget,effort,model) VALUES(?,?,?,?,?,?,?)")
    const batch = eligible.slice(0, count ?? names!.length)
    for (const row of batch) insert.run(row.unit, row.symbol, row.source, note?.trim() ?? null, budget_minutes ?? null,
      args.effort ?? (args.model ? lane?.effort ?? null : null), selectedModel)
    return { added: batch.length, ...(names && { skipped: names.length - batch.length }),
      ...(!batch.length && { hint: "Check open_targets for current names and available work." }) }
  }).immediate()
}

export function remove(db: Database, names: Names) {
  return db.transaction(() => {
    const rows = db.query<{ id: number; unit: string; symbol: string }, []>(
      "SELECT min(id) id,unit,symbol FROM lead_target WHERE state='waiting' GROUP BY unit,symbol").all()
    const selected = resolveNames(rows, names)
    for (const row of selected) db.run("UPDATE lead_target SET state='removed' WHERE state='waiting' AND unit=? AND symbol=?", [row.unit, row.symbol])
    return { removed: selected.length, skipped: names.length - selected.length }
  }).immediate()
}
