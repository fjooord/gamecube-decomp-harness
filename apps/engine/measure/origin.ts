import { posix } from "node:path"
import type { Measurement } from "./history"

const notice = "Changes made in this run cannot serve as independent evidence. Check the listed files and affected functions before citing a twin."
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

  // A frozen index can still point to a line in a file edited since the
  // game was prepared. Match explicit paths and paths in draft/why/grep.
  describe(commit: string | undefined, path: string, text: string) {
    const version = commit && this.versions.get(commit)
    if (!version) return
    const paths = new Set([normalized(path)])
    for (const [name] of text.matchAll(/(?:src|libs|include)\/[\w./+-]+\.(?:cpp|hpp|inc|cp|c|h)\b/g)) paths.add(name)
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
export function annotate(text: string, origin: Origin | undefined) {
  if (!origin) return text
  const label = JSON.stringify(origin)
  if (label.length > 8000) return notice + " This result includes too many changed functions to list. Do not cite it.\n" + text
  if (text.trimStart().startsWith("{")) {
    try {
      const value = JSON.parse(text)
      delete value.madeInThisRun
      return JSON.stringify({ madeInThisRun: origin, ...value })
    }
    catch { /* Truncated tool output is still readable as text. */ }
  }
  return label + "\n" + text
}
