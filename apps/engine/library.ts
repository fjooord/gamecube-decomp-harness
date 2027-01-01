import type { Database } from "bun:sqlite"
import { Schema } from "effect"

export const libraryTables = ["lesson", "fact", "link", "follow_up"] as const
export type LibraryTable = (typeof libraryTables)[number]
export const LIBRARY_CHAR_BUDGET = 8_000

type Fields = Record<string, unknown>
type Entry = Fields & { id: string; symbol: string; origin: "made in this run" }
type Row = { rowid: number; at: number; symbol: string; source: string; data: string; exact: number }
type Indexed = Omit<Row, "data"> & {
  table: LibraryTable; id: string; text: string; name: string; path: string; subjects: string[]; backed: boolean
}
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))

// Search values, never JSON field names, escapes or delimiters.
function values(value: unknown): string {
  return value && typeof value === "object" ? Object.values(value).map(values).join("\n") : String(value ?? "")
}

function factKey({ subject, type }: Fields) {
  // Subject fields are flat. A different property order must not resurrect a cleared fact.
  return JSON.stringify([subject && typeof subject === "object" ? Object.entries(subject).sort() : subject, type])
}

// One bit per record in a group of 32. A hash collision only adds a candidate:
// every candidate still has to contain the literal query. Costs 1 KiB per record.
const buckets = 8192
function trigram(text: string, i: number) {
  return ((text.charCodeAt(i) * 31 + text.charCodeAt(i + 1)) * 31 + text.charCodeAt(i + 2)) & (buckets - 1)
}

function wholeWord(text: string, word: string) {
  for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1))
    if (!/\w/.test(text[i - 1] ?? "") && !/\w/.test(text[i + word.length] ?? "")) return true
  return false
}

function rank(entry: Indexed, terms: string[]) {
  let tier = 0
  for (const term of terms) {
    if (!entry.text.includes(term)) return 0
    // Short registers and words in a fallback must stand alone (r3 is not r31).
    if (terms.length > 1 && /^\w{1,3}$/.test(term) && !wholeWord(entry.text, term)) return 0
    const level = entry.name === term ? 5 : entry.path === term ? 4
      : entry.path.endsWith("/" + term) || entry.subjects.includes(term) ? 3
      : entry.name.includes(term) || entry.path.includes(term) ? 2 : 1
    tier = Math.max(tier, level)
  }
  return tier * 3 + Number(entry.backed) + entry.exact
}

function recent(a: Indexed, b: Indexed) {
  return b.at - a.at || b.rowid - a.rowid || a.table.localeCompare(b.table)
}

// Clip only the returned copy. Keep record IDs, test references and leading evidence.
function bounded(entry: Entry, limit: number): Entry {
  if (JSON.stringify(entry).length <= limit) return entry
  entry.truncated = true
  for (const field of ["evidence", "test_ids"]) {
    const items = entry[field]
    if (!Array.isArray(items) || items.length <= 3) continue
    entry[field + "_omitted"] = items.length - 3
    entry[field] = items.slice(0, 3)
  }
  for (let cap = 1024; cap >= 32; cap /= 2) {
    if (JSON.stringify(entry).length <= limit) return entry
    for (const [key, value] of Object.entries(entry)) {
      if (key !== "id" && key !== "symbol" && typeof value === "string" && value.length > cap)
        entry[key] = value.slice(0, cap) + "…"
    }
  }
  if (JSON.stringify(entry).length <= limit) return entry
  return { id: entry.id, symbol: entry.symbol.slice(0, 128), origin: entry.origin, truncated: true }
}

export class LibraryIndex {
  private readonly last = { lesson: 0, fact: 0, link: 0, follow_up: 0 }
  private readonly rows: (Indexed | undefined)[] = []
  private readonly facts = new Map<string, number>()
  private readonly bits: Uint32Array[] = []

  constructor(private readonly db: Database) {}

  // Each journal table is append-only. Four indexed seeks see both local and
  // cross-connection appends without writing to the journal or scanning events.
  private refresh() {
    for (const table of libraryTables) {
      // Look up only cited tests by ID. Otherwise SQLite may scan every test of each job.
      const exact = table === "lesson" ? `EXISTS (
        SELECT 1 FROM json_each(e.data, '$.test_ids') AS ref
        CROSS JOIN test t ON t.id=ref.value AND t.job=e.job WHERE t.score=100)` : "0"
      const delta = this.db.query<Row, [number]>(`SELECT e.rowid, e.at, j.symbol, j.source, e.data, ${exact} AS exact
        FROM ${table} e JOIN job j ON j.id=e.job WHERE e.rowid>? ORDER BY e.rowid`)
      for (const row of delta.iterate(this.last[table])) {
        const data = decode(row.data)
        this.last[table] = row.rowid
        const index = this.rows.length
        if (table === "fact") {
          const key = factKey(data)
          const previous = this.facts.get(key)
          if (previous !== undefined) this.rows[previous] = undefined
          if (data.op !== "write") { this.facts.delete(key); continue }
          this.facts.set(key, index)
        }
        const { symbol, source, at, rowid } = row
        const name = symbol.toLowerCase(), path = source.toLowerCase()
        const subjects = [data.subject, data.from, data.to].filter(Boolean).map(v => values(v).toLowerCase())
        const id = `${table}-${rowid}`
        const text = [name, path, values(data).toLowerCase()].join("\n")
        const backed = [data.evidence, data.test_ids].some(v => Array.isArray(v) && v.length > 0) ||
          !!(data.kind && data.locator)
        this.rows.push({ table, id, rowid, at, source, symbol, name, path, text, subjects, backed, exact: row.exact })
        const group = this.bits[index >>> 5] ??= new Uint32Array(buckets)
        const bit = 1 << (index & 31)
        for (let i = 0; i + 2 < text.length; i++) group[trigram(text, i)] |= bit
      }
    }
  }

  private matches(terms: string[]) {
    const keys: number[] = []
    for (const term of terms)
      for (let i = 0; i + 2 < term.length; i++) keys.push(trigram(term, i))
    const found: { row: Indexed; score: number }[] = []
    for (const [block, group] of this.bits.entries()) {
      let mask = -1
      for (const key of keys) {
        mask &= group[key]
        if (!mask) break
      }
      while (mask) {
        const bit = 31 - Math.clz32(mask)
        mask ^= 1 << bit
        const row = this.rows[block * 32 + bit]
        if (!row) continue
        const score = rank(row, terms)
        if (score) found.push({ row, score })
      }
    }
    return found.sort((a, b) => b.score - a.score || recent(a.row, b.row)).map(hit => hit.row)
  }

  private find(query: string) {
    if (!query) return this.rows.filter(row => row !== undefined).sort(recent)
    if (/^(lesson|fact|link|follow_up)-\d+$/.test(query))
      return this.rows.filter((row): row is Indexed => row?.id === query)
    const exact = this.matches([query])
    if (exact.length || !/\s/.test(query)) return exact
    return this.matches([...new Set(query.split(/\s+/))])
  }

  search(query: string): Entry[] {
    this.refresh()
    const rows = this.find(query.trim().toLowerCase())
    const out: Entry[] = []
    // Reserve space for the omission count and a few IDs for direct retrieval.
    let remaining = LIBRARY_CHAR_BUDGET - 2
    for (const { table, rowid, id, symbol, source, exact } of rows.slice(0, 20)) {
      const { data } = this.db.query<{ data: string }, [number]>(`SELECT data FROM ${table} WHERE rowid=?`).get(rowid)!
      // Preserve a detailed first hit, including query terms late in its observation.
      // Keep room for a second result and the omission notice even on a broad query.
      const limit = rows.length === 1 ? remaining : out.length === 0 ? 4800 : 2400
      const entry = bounded({ ...decode(data), id, symbol, source, origin: "made in this run",
        ...(table === "lesson" && { has_test_scoring_100: !!exact }) }, limit)
      const size = JSON.stringify(entry).length + Number(out.length > 0)
      if (size > remaining - (out.length + 1 < rows.length ? 480 : 0)) break
      remaining -= size
      out.push(entry)
    }
    if (out.length < rows.length) out.push({
      id: "library-truncated", symbol: "More matches. Search by ID to read one.", origin: "made in this run",
      truncated: true, total: rows.length, omitted: rows.length - out.length,
      omitted_ids: rows.slice(out.length, out.length + 8).map(row => row.id)
    })
    return out
  }
}
