import { held, settle } from "../held"
import { retryHeldReview } from "../held-retry"
import { Journal } from "../store"
import { Database } from "bun:sqlite"
import { realpathSync } from "node:fs"
import { createInterface } from "node:readline"
import { Effect } from "effect"
import { Type as T, type Static, type TSchema } from "typebox"
import { Value } from "typebox/value"
import { mcp, type Tool } from "../mcp"
import { normalizeLanes, type WorkerLane } from "../model"
import { Catalog } from "./report"
import { followUps, job, signal, status } from "./summary"
import { add, effort, filter, names, note, open, remove, text } from "./targets"

const strict = { additionalProperties: false }
const integer = (minimum: number, maximum = Number.MAX_SAFE_INTEGER) => T.Integer({ minimum, maximum })
const laneModel = T.String({ minLength: 1, maxLength: 1000, pattern: "^\\S+$" })
const page = { limit: T.Optional(integer(1, 25)), offset: T.Optional(integer(0)) }
function tool<S extends TSchema>(name: string, description: string, inputSchema: S,
  execute: (args: Static<S>, abort: AbortSignal) => unknown): Tool {
  return { name, description, inputSchema, async execute(args, abort) {
    if (!Value.Check(inputSchema, args)) throw new Error(`Check ${name} arguments against tools/list. ${description}`)
    try { return JSON.stringify(await execute(args, abort)) }
    catch (error) {
      if (error instanceof Error && error.name === "SQLiteError")
        throw new Error("Check the engine journal and retry. " + error.message)
      throw error
    }
  } }
}

export function leadTools(db: Database) {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='lead_settings'").get())
    throw new Error("Start engine run --workers N on this journal first.")
  const settings = db.query<{ game: string }, []>("SELECT game FROM lead_settings").get()
  if (!settings) throw new Error("Start engine run --workers N on this journal first.")
  const catalog = new Catalog(db, settings.game)
  return [
    tool("status", "See game gains today, capacity, results, faults, stalled jobs and tokens for about the last hour. gained counts newly exact functions per job. Use offset to page through active jobs.",
      T.Object({ offset: page.offset }, strict), a => db.transaction(() => status(db, catalog, a.offset))()),
    tool("held", "List held patches, readings and review retries. Use the job id to settle or retry a missing reading.",
      T.Object(page, strict), a => held(db, a.offset, a.limit)),
    tool("retry_held_review", "Request fresh checks and two new readings for one held job missing only the second reading. Requires a positive first reading. Grants no approval.",
      T.Object({ id: text, reason: note }, strict), a => retryHeldReview(new Journal(db), catalog, a.id, a.reason)),
    tool("settle_held", "Accept a held patch for a fresh import or refuse it with a clue for the next worker.",
      T.Object({ id: text, decision: T.Union([T.Literal("accept"), T.Literal("refuse")]), reason: note }, strict),
      a => settle(db, a.id, a.decision, a.reason)),
    tool("open_targets", "List available functions, nearest to 100% first. Use min_wrong and sort hardest for difficult functions. code_errors counts errors outside the frame in the last checked edit, or null if unknown. highestEffort shows prior thinking. Pass next as offset.",
      T.Object({ filter: T.Optional(filter), ...page }, strict),
      a => db.transaction(() => open(db, catalog, a.filter ?? {}, a.offset ?? 0, a.limit ?? 10))()),
    tool("add_targets", "Queue names or a filter with count and optional effort and budget_minutes. Retry with a new note or higher effort than all previous tries.",
      T.Object({ names: T.Optional(names), filter: T.Optional(filter), count: T.Optional(integer(1, 256)),
        effort: T.Optional(effort), model: T.Optional(text), note: T.Optional(note), budget_minutes: T.Optional(T.Number({ exclusiveMinimum: 0, maximum: 1440 })) }, strict),
      a => add(db, catalog, a)),
    tool("set_lanes", "Set model-aware worker lanes. Each lane has a model, a positive worker capacity and its default effort. Total capacity cannot exceed 128. Use set_workers with zero to drain while retaining the lanes.",
      T.Object({ lanes: T.Array(T.Object({ model: laneModel, workers: integer(1, 128), effort }, strict), { minItems: 1, maxItems: 16 }) }, strict),
      a => {
        const lanes = normalizeLanes(a.lanes as WorkerLane[])
        db.run("UPDATE lead_settings SET lanes=?,workers=?", [JSON.stringify(lanes), lanes.reduce((sum, lane) => sum + lane.workers, 0)])
        return { lanes, workers: lanes.reduce((sum, lane) => sum + lane.workers, 0) }
      }),
    tool("remove_targets", "Remove waiting functions by name. Use stop_job for running work.",
      T.Object({ names }, strict), a => remove(db, a.names)),
    tool("set_workers", "Change capacity from 0 to 128. Zero drains active jobs. Optionally set per_file to 1, 2 or 3. Free files go first. Lower limits let active jobs finish.",
      T.Object({ workers: integer(0, 128), per_file: T.Optional(integer(1, 3)) }, strict), a => {
        const configured = db.query<{ lanes: string | null }, []>("SELECT lanes FROM lead_settings").get()?.lanes
        if (a.workers > 0 && configured) throw new Error("Use set_lanes to change capacity while worker lanes are configured.")
        if (a.per_file === undefined) db.run("UPDATE lead_settings SET workers=?", [a.workers])
        else db.run("UPDATE lead_settings SET workers=?,per_file=?", [a.workers, a.per_file])
        return a
      }),
    tool("stop_job", "Ask the engine to interrupt one active job by id and keep any saved check.",
      T.Object({ id: text }, strict), a => {
        if (!db.run(`UPDATE lead_target SET stop=1 WHERE state='active' AND job=?
          AND EXISTS(SELECT 1 FROM job WHERE id=lead_target.job AND ended IS NULL)`, [a.id]).changes)
          throw new Error("Check status and use the id of an active queue job.")
        return { stopping: a.id }
      }),
    tool("job", "Inspect one job by id for recent ideas, scores, newly exact functions (gained), checks, review decisions and the end reason.",
      T.Object({ id: text }, strict), a => job(db, a.id)),
    tool("follow_ups", "Read worker requests, open first. Pass a numeric id as done to close one.",
      T.Object({ done: T.Optional(integer(1)), ...page }, strict), a => followUps(db, a.done, a.offset ?? 0, a.limit ?? 8)),
    tool("wait", "Wait until waiting targets fall to low, a fault arrives or minutes expire. Pass cursor from status or the previous wait to catch intervening faults.",
      T.Object({ low: T.Optional(integer(0)), minutes: T.Optional(T.Number({ exclusiveMinimum: 0, maximum: 30 })),
        cursor: T.Optional(T.Object({ fault: integer(0), refused: integer(0) }, strict)) }, strict),
      async (a, abort) => {
        const start = a.cursor ?? signal(db, catalog)
        const end = performance.now() + (a.minutes ?? 3) * 60000
        while (!abort.aborted) {
          const { waiting, ...cursor } = signal(db, catalog)
          const reason = cursor.fault > start.fault || cursor.refused > start.refused ? "fault" :
            waiting <= (a.low ?? 0) ? "low" : performance.now() >= end ? "timeout" : null
          if (reason) return { reason, waiting, cursor }
          await Bun.sleep(Math.min(500, Math.max(0, end - performance.now())))
        }
        throw new Error("Wait cancelled. Read status to resume.")
      })
  ]
}

// Reuse the worker protocol without binding a socket. Independent requests
// keep a pending wait from blocking control calls on this same connection.
export const serveLead = Effect.fn("engine.lead")(function* (path: string) {
  const db = yield* Effect.acquireRelease(Effect.try(() => new Database(realpathSync(path), { readwrite: true, strict: true })),
    db => Effect.sync(() => db.close()))
  const tools = yield* Effect.try(() => {
    db.run("PRAGMA busy_timeout=5000")
    return leadTools(db)
  })
  yield* Effect.tryPromise(async signal => {
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity, signal })
    const pending = new Map<string | number, AbortController>()
    const handle = async (line: string) => {
      const msg = JSON.parse(line)
      if (msg.method === "notifications/cancelled") {
        pending.get(msg.params?.requestId)?.abort()
        return
      }
      if (msg.id === undefined) return
      const abort = new AbortController()
      pending.set(msg.id, abort)
      try {
        const handler = mcp(tools, (t, args) => t.execute(args, abort.signal))
        const response = await handler.fetch(new Request("http://stdio", { method: "POST", body: line }))
        if (!response.ok) throw new Error("Invalid request")
        const output = await response.text()
        if (!abort.signal.aborted) process.stdout.write(output + "\n")
      } finally { pending.delete(msg.id) }
    }
    try {
      for await (const line of input) void handle(line).catch(() =>
        process.stdout.write('{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Send a valid JSON-RPC request."}}\n'))
    } finally {
      for (const controller of pending.values()) controller.abort()
    }
  })
}, Effect.scoped)
