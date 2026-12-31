import { posix } from "node:path"
import type { Measurement } from "./history"

const notice = "Changes made in this run cannot serve as independent evidence. Check originals in /work/build/gc-base/people/."
const normalized = (name: string) => posix.resolve("/work", name).replace(/^\/work\/(?:build\/gc-base\/)?/, "")

// The recorder replays only accepted rows of the current generation. A
// worker may still be on an earlier revision when it calls a tool.
export class RunChanges {
  private versions = new Map<string, number>()
  private files = new Map<string, Map<string, number>>()

  remember(patch: string, result: Measurement) {
    if (!result.revision) return
    const version = this.versions.size + 1
    this.versions.set(result.revision, version)
    for (const [, path] of patch.matchAll(/^\+\+\+ b\/(.+)$/gm)) {
      const functions = this.files.get(path) ?? new Map<string, number>()
      for (const { unit, symbol } of result.changes) {
        const key = unit + " / " + symbol
        if (!functions.has(key)) functions.set(key, version)
      }
      this.files.set(path, functions)
    }
  }

  // Match explicit paths and paths quoted in patches, claims or grep hits.
  describe(commit: string | undefined, path: string, text: string) {
    const version = commit && this.versions.get(commit)
    if (!version) return
    const direct = normalized(path)
    if (direct === "people" || direct.startsWith("people/")) return
    const paths = new Set([direct])
    for (const [name] of text.matchAll(/(?:people\/)?(?:src|libs|include)\/[\w./+-]+\.(?:cpp|hpp|inc|cp|c|h)\b/g))
      if (!name.startsWith("people/")) paths.add(name)
    const files = []
    for (const file of paths) {
      const affected = this.files.get(file)
      if (!affected) continue
      const functions = [...affected].filter(([, at]) => at <= version).map(([name]) => name)
      if (functions.length) files.push({ file, functions })
    }
    if (files.length) return { notice, files }
  }
}

export type Origin = NonNullable<ReturnType<RunChanges["describe"]>>

type Summary = { notice: string; files: { file: string; functions: string[]; omitted: number }[]; otherFiles: number }

// Include the JSON field name and separator in the space allowance. Start
// with a count for each file, then prefer names mentioned in the question.
export function summarize(origin: Origin | undefined, focus: string, seen?: Set<string>) {
  if (!origin) return
  const files = origin.files.filter(f => !seen?.has(f.file))
  if (!files.length) return
  const limit = seen ? 600 : 2500
  const summary: Summary = { notice, files: [], otherFiles: files.length }
  const fits = () => JSON.stringify({ madeInThisRun: summary }).length <= limit
  const names = new Set(focus.match(/[a-zA-Z_][\w]*/g))
  const items = []
  for (const { file, functions } of files) {
    const row = { file, functions: [] as string[], omitted: functions.length }
    summary.files.push(row)
    if (!fits()) { summary.files.pop(); break }
    seen?.add(file)
    summary.otherFiles--
    for (const full of functions) {
      const symbol = full.split(" / ")[1]
      items.push({ row, symbol, named: names.has(symbol) || names.has(symbol.split("__")[0]) })
    }
  }
  let count = 0
  for (const { row, symbol } of items.sort((a, b) => Number(b.named) - Number(a.named))) {
    if (seen && count === 8) break
    row.functions.push(symbol)
    row.omitted--
    if (!fits()) { row.functions.pop(); row.omitted++; continue }
    count++
  }
  return summary
}

export function annotate(tool: string, text: string, origin: Origin | undefined, seen?: Set<string>) {
  if (tool !== "read" && tool !== "grep" && tool !== "diff") return text
  const summary = summarize(origin, text, seen)
  if (!summary) return text
  const label = JSON.stringify(summary)
  return text.slice(0, 31999 - label.length) + "\n" + label
}

export type ShownOrigin = NonNullable<ReturnType<typeof summarize>>
