import { Database } from "bun:sqlite"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { Effect, Schema } from "effect"
import type { Job } from "./queue"

const peer = { unit: Schema.String, symbol: Schema.String, file: Schema.String, matched: Schema.Boolean }
const site = { line: Schema.Number, code: Schema.String }
const edge = Schema.Struct({ ...peer, callSite: Schema.optionalKey(Schema.Struct({ file: Schema.String, ...site })) })
const use = { depth: Schema.Number, line: Schema.optionalKey(Schema.Number), code: Schema.optionalKey(Schema.String) }
const page = Schema.Struct({
  target: Schema.Struct(peer), callerCount: Schema.Number, calleeCount: Schema.Number,
  callers: Schema.Array(edge), callees: Schema.Array(edge), recorded: Schema.Boolean,
  sharedInlines: Schema.Array(Schema.Struct({
    inline: Schema.String, here: Schema.Struct(use), examples: Schema.Array(Schema.Struct({ ...peer, ...use }))
  })),
  truncated: Schema.optionalKey(Schema.Boolean)
})
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(page))
const guide = "Calls are resolved direct branches in the original. Files, lines, matched status and observed inlining refer to build/gc-base/people/, before worker edits. Examples are clues only."

export type Related = (target: Pick<Job, "unit" | "symbol">) => unknown

// One immutable database per prepared game, outside of the copies given to workers.
// A failed or stale optional index must never take down the queue or leak stale answers.
export function openRelated(game: string, path = realpathSync(game) + ".related.sqlite") {
  if (!existsSync(path)) return
  const people = join(game, "build/gc-base/people")
  const revision = readFileSync(join(people, "revision"), "utf8").trim()
  const hash = new Bun.CryptoHasher("sha256").update(readFileSync(join(people, "report.json"))).digest("hex")
  const db = new Database(path, { readonly: true, strict: true })
  try {
    const meta = db.query<{ revision: string; version: number; report: string }, []>("SELECT * FROM meta").get()
    if (!meta || meta.version !== 1 || !/^[0-9a-f]{40}$/.test(revision) || meta.revision !== revision || meta.report !== hash)
      throw new Error("The related index does not match the prepared game. Rebuild from the pinned source.")
    const query = db.query<{ page: string }, [string, string]>("SELECT page FROM related WHERE unit=? AND symbol=?")
    const lookup: Related = ({ unit, symbol }) => {
      const row = query.get(unit, symbol)
      if (!row) return { error: "No such unit and symbol in the pinned game.", revision }
      const result = decode(row.page)
      if (result.target.unit !== unit || result.target.symbol !== symbol) throw new Error("Wrong related target.")
      return { revision, guide, ...result }
    }
    return { lookup, close: () => db.close() }
  } catch (cause) {
    db.close()
    throw cause
  }
}

export const relatedForGame = (game: string) => Effect.acquireRelease(
  Effect.try(() => existsSync(game) ? openRelated(game) : undefined).pipe(Effect.catch(error => Effect.sync(() => {
    console.warn("related disabled:", String(error.cause))
    return undefined
  }))),
  index => Effect.sync(() => index?.close())
)
