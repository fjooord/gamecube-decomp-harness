import { Type as T, type Static } from "typebox"
import type { impactRows } from "./facts"

// gc scans every argument for options. Do not let a name be one, even when
// passed in its own argv slot. Unit names are project keys such as mario/MoveBG/MapObjTown.
export const diffArgs = T.Object({
  unit: T.Optional(T.String({ maxLength: 512, pattern: "^[A-Za-z0-9_][A-Za-z0-9_.+-]*(/[A-Za-z0-9_][A-Za-z0-9_.+-]*)*$" })),
  symbol: T.Optional(T.String({ maxLength: 1024, pattern: "^[A-Za-z0-9_.$@][A-Za-z0-9_.$@:<>,*&()+~ -]*$" })),
  rows: T.Optional(T.Integer({ minimum: 1, maximum: 120 }))
}, { additionalProperties: false })

type Sections = ReturnType<typeof impactRows>
const names = [
  "files", "edits", "users", "gaps", "editWarnings", "better", "worse", "falls", "warnings", "evidence", "reasons",
  "parts", "frame_parts", "sizes", "values", "map_errors", "forms", "calls", "wrongSlots", "nearer", "farther",
  "alternatives", "relocations"
] as const satisfies readonly (keyof Sections)[]
const position = T.Optional(T.Integer({ minimum: 0, maximum: 8 * 1024 * 1024 }))
export const impactArgs = T.Object({
  section: T.Optional(T.Enum(names, { type: "string" })),
  offset: position, limit: T.Optional(T.Integer({ minimum: 1, maximum: 100 })),
  start: T.Optional(T.Integer({ minimum: 0, maximum: 64 * 1024 * 1024, description: "Only for continuing one oversized row." }))
}, { additionalProperties: false })

export const impactDescription = "Inspect the current patch. Call with {} for files and counts. Choose a section and follow next as arguments. " +
  "edits shows archived tests with each edit removed. users lists other measured functions by zero-based edit index. " +
  "gaps flags incomplete tests, omitted names and unmeasured users. alternatives and relocations are archived exact probes. " +
  "Counts cover recorded rows only. better, worse and falls only track score movements. Equal scores do not prove unchanged code or data."

// Never cut the response in the middle of a record. One unusually long
// warning, group or probe remains readable in consecutive JSON fragments.
export function impactPage(sections: Sections, { section, offset = 0, limit = 40, start = 0 }: Static<typeof impactArgs>) {
  if (!section) {
    const files = sections.files.slice(0, 20).filter(file => JSON.stringify(file).length <= 1024)
    return {
      counts: Object.fromEntries(names.map(name => [name, sections[name].length])),
      files, filesOmitted: sections.files.length - files.length,
      incompleteEdits: sections.gaps.filter(g => !g.complete).length,
      editsWithUnmeasuredUsers: sections.gaps.filter(g => g.unmeasuredUsers).length,
      omittedOtherRows: sections.gaps.reduce((n, g) => n + (g.omitted ?? 0), 0),
      guide: impactDescription
    }
  }
  const source = sections[section]
  const total = source.length
  const rows: unknown[] = []
  let left = 24000
  for (let i = offset; i < Math.min(total, offset + limit); i++) {
    const text = JSON.stringify(source[i])
    if (start || text.length > left) {
      if (rows.length) break
      if (start >= text.length) return { error: "Past the end of this row." }
      const fragment = text.slice(start, start + 10000)
      const end = start + fragment.length
      return { section, total, offset, start, fragment, rowLength: text.length,
        next: end < text.length ? { section, offset, limit, start: end } :
          offset + 1 < total ? { section, offset: offset + 1, limit } : null }
    }
    rows.push(source[i])
    left -= text.length + 1
  }
  const end = offset + rows.length
  return { section, total, offset, rows, next: end < total ? { section, offset: end, limit } : null }
}
