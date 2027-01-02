import { Database } from "bun:sqlite"
import { Effect, Schema } from "effect"
import { emptyUsage } from "../gateway"
import { inspectionTools, type AgentHost, type Tool } from "../mcp"
import { secondModel } from "../pair"
import { defaultReviewer, reviewerEffort, reviewPrompt, type Reviewer } from "../review"
import { cliReviewer, verdictSchema } from "../review-cli"
import { sandbox } from "../sandbox"
import { Journal } from "../store"
import { tools, type Progress } from "../tools"
import { ReplayError, sha, type Archive, type Snapshot, type Staged } from "./inputs"

export const models = [defaultReviewer, secondModel].map(model => ({ model, effort: reviewerEffort(model) }))
type Save = (name: string, value: unknown) => void

// No engine database, queue, worker, settlement or publisher. checkFinish owns
// input construction, read-only tool lifetimes, retry policy and reviewPair.
class Capture extends Journal {
  decision?: unknown
  constructor(private row: Snapshot, private record: Save) { super(new Database(":memory:")) }
  override exactTests() { return [...this.row.tests] }
  override event(_job: string, kind: string, data: unknown) {
    if (kind === "check") return
    if (kind === "review") this.decision = data
    this.record(kind, data)
  }
}

async function probe(tools: Tool[], row: Snapshot, signal: AbortSignal) {
  const probes: Record<string, unknown> = {
    read: { path: row.source, lines: 4 }, grep: { path: row.source, pattern: "." },
    glob: { pattern: row.source }, diff: {}, draft: {}, why: {}, impact: { section: "edits" }
  }
  const results: Record<string, string> = {}
  for (const [name, args] of Object.entries(probes)) {
    const tool = tools.find(t => t.name === name)
    if (!tool) throw new Error("Missing inspection " + name)
    const text = await tool.execute(args, signal)
    if (!text.trim() || text === "No patch is under review." || text === "Check the required fields and their types.")
      throw new Error("Inspection failed: " + name)
    if (name === "impact" && !JSON.parse(text).rows?.length) throw new Error("No archived edits")
    if (name === "diff" && JSON.parse(text.split("\n")[0]).score !== row.check.score_after)
      throw new Error("Inspection saw a different patch")
    results[name] = sha(text)
  }
  return results
}

const reading = Schema.Struct({
  verdict: Schema.String, why: Schema.String, model: Schema.optionalKey(Schema.String), class: Schema.optionalKey(Schema.String)
})
const pair = Schema.Struct({ verdict: Schema.String, first: reading, second: reading })

export const replay = Effect.fn("stackEval.replay")(function* (
  archive: Archive, row: Snapshot, game: string, staged: Staged, image: string, save: Save,
  host?: AgentHost["Service"], prompt = reviewPrompt
) {
  const box = yield* sandbox({ image, game, commandSeconds: 90 })
  let seq = 0
  const record: Save = (name, data) => save(String(++seq).padStart(4, "0") + "-" + name, data)
  const journal = yield* Effect.acquireRelease(Effect.sync(() => new Capture(row, record)), j => Effect.sync(() => j.db.close()))
  const state: Progress = {
    writing: false, repeats: 0, budgetMs: 0, deadline: 0, commit: row.check.commit,
    firstDiff: staged.first.rows, stackOnly: staged.first.stack_only
  }
  let inputHash: string | undefined
  let failedProbe: string | undefined
  function reader(model: string): Reviewer {
    return async (input, signal) => {
      const hash = sha(JSON.stringify(input))
      if (inputHash && inputHash !== hash) throw new Error("Invalid request: reader inputs differ")
      if (!inputHash) {
        save("input", input)
        save("schema", JSON.parse(verdictSchema(input.frame_parts?.map(p => p.id))))
        inputHash = hash
      }
      record("started", { model, inputHash: hash, at: Date.now() })
      const inspections = inspectionTools(reviewTools)
      if (!host) {
        try {
          if (model === defaultReviewer) save("probes", await probe(inspections, row, signal))
        } catch (error) {
          failedProbe = String(error)
          throw new Error("Invalid request: inspection probe failed")
        }
        // Exercise the production parser and pair boundary. No synthetic
        // answer or decision is reported as a model observation.
        return { classified: true, model, usage: emptyUsage(), text: JSON.stringify({
          class: "uncertain", why: "Offline preflight", lines: [], hint: "",
          frame_parts: input.frame_parts?.map(({ id }) => ({ id, fact: "none", where: "" }))
        }) }
      }
      const request = cliReviewer({
        model, effort: reviewerEffort(model), prompt, host, tools: () => inspections,
        retry: (attempt, ms) => record("retry", { model, attempt, ms }), reply: () => {}
      })
      try {
        const response = await request(input, signal)
        record("response", response)
        return response
      } catch (error) {
        record("request-failure", { model, error: String(error) })
        throw error
      }
    }
  }
  // Replay the archived check, never run a new compiler gate or replace its
  // facts. All inspection actions still run against the isolated patched tree.
  const { reason, support, ...check } = row.check
  const checked = JSON.stringify(check)
  const { reviewTools, checkFinish } = tools(row, row.job, journal, {
    ...box, gc: (args, input) => args[0] === "check" ? Effect.succeed(checked) : box.gc(args, input)
  }, state, reader(defaultReviewer), () => {}, {
    second: reader(secondModel), facts: () => Effect.succeed(row.report),
    recheckPatch: () => Effect.succeed(checked), ...(support && { importSupport: support }),
    shared: {
      latest: () => check.commit, origin: archive.origin,
      integrate: () => Effect.succeed({ reason: "verification failed" as const, detail: "Publication disabled in replay" })
    }
  })
  yield* checkFinish(reason, true, true)
  if (failedProbe || state.reviewerError || !journal.decision)
    return yield* new ReplayError({ message: failedProbe ?? state.reviewerError ?? "No combined decision" })
  if (host) save("decision", journal.decision)
  const parsed = Schema.decodeUnknownOption(pair)(journal.decision)
  if (parsed._tag === "None") return yield* new ReplayError({ message: "Incomplete pair. See the recorded review and request failures." })
  const decision = parsed.value
  if (decision.first.model !== defaultReviewer || decision.second.model !== secondModel ||
      decision.first.why === "no readable verdict" || decision.second.why === "no readable verdict")
    return yield* new ReplayError({ message: "Missing or unreadable reading" })
  return host ? { status: "complete", inputHash, first: decision.first.verdict, firstClass: decision.first.class,
    second: decision.second.verdict, secondClass: decision.second.class, combined: decision.verdict }
    : { status: "preflight", inputHash }
})
