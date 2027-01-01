import { Cause, Data, Effect, Exit, Schema, Scope } from "effect"
import { conversation } from "./agent"
import { measureFacts } from "./facts"
import type { Approval, Takeout } from "./jobs"
import { scriptedFacts, type Script } from "./fake"
import { requeueRepair, type Pending } from "./lead/run"
import type { Block, Reply } from "./gateway"
import { AgentHost, type Tool } from "./mcp"
import { contextFor, type ModelConfig } from "./model"
import { handOver, workerPrompt, writerPrompt, writeUp } from "./prompt"
import { search } from "./search"
import { targetArgs, type Job } from "./queue"
import { defaultReviewer, diffRows, reviewPrompt, reviewerEffort, type Reviewer } from "./review"
import { secondModel } from "./pair"
import { cliReviewer } from "./review-cli"
import { sandbox, type Sandbox, type SandboxConfig, type SandboxError } from "./sandbox"
import type { SharedGame } from "./measure"
import type { Journal } from "./store"
import { tools, type Check, type Progress } from "./tools"
import { importLog, logArgs, logDirectory } from "./tries"
import { repairSearch } from "./repair"

export class WorkerError extends Data.TaggedError("WorkerError")<{ message: string; cause?: unknown }> {}

function observe(journal: Journal, id: string, config: WorkerConfig, tools: Tool[], system: string) {
  journal.event(id, "system", system)
  journal.event(id, "model", { model: config.model, thinking: config.thinking, contextWindow: config.contextWindow })
  journal.event(id, "message", { role: "system", content: system, timestamp: Date.now(),
    sections: { preamble: system, cwd: "/work" },
    toolsAdded: tools.map(({ name, description, inputSchema }) => ({ name, description, parameters: inputSchema })) })
  return transcript(journal, id, config)
}

function transcript(journal: Journal, id: string, config: ModelConfig) {
  const pending: Array<Extract<Block, { type: "toolCall" }>> = []
  return {
    user(text: string) {
      pending.length = 0
      journal.event(id, "message", { role: "user", content: [{ type: "text", text }], timestamp: Date.now() })
    },
    reply({ content, usage, responseId, rawStopReason, reasoning }: Reply) {
      const totalTokens = usage.input + usage.cacheRead + usage.cacheWrite + usage.output
      for (const block of content) if (block.type === "toolCall") pending.push(block)
      const codex = config.model.startsWith("gpt-")
      journal.event(id, "message", {
        role: "assistant", content, model: config.model, timestamp: Date.now(), thinkingLevel: config.thinking,
        api: codex ? "openai-responses" : "anthropic-messages", provider: codex ? "codex-lb" : "anthropic",
        responseId, rawStopReason, usage: { ...usage, totalTokens, reasoning: reasoning ?? 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: content.some(b => b.type === "toolCall") ? "toolUse" : "stop"
      }, totalTokens)
    },
    async execute(tool: Tool, args: unknown, signal: AbortSignal) {
      const start = Date.now()
      const index = pending.findIndex(b => b.name === tool.name)
      const toolCallId = index < 0 ? crypto.randomUUID() : pending.splice(index, 1)[0].id
      journal.event(id, "call", { type: "tool_execution_start", toolName: tool.name, toolCallId, args })
      let text = "", error = false
      try {
        text = await tool.execute(args, signal)
        return text
      } catch (e) {
        error = true
        text = signal.aborted ? "Tool interrupted." : String(e)
        throw e
      } finally {
        journal.event(id, "answer", { name: tool.name, id: toolCallId, ms: Date.now() - start, text, error })
        journal.event(id, "message", { role: "toolResult", toolName: tool.name, toolCallId, timestamp: Date.now(),
          content: [{ type: "text", text }], isError: error })
      }
    }
  }
}

export type WorkerConfig = SandboxConfig & ModelConfig & {
  search?: boolean
  factsTool?: string
  batchRetry?: (job: Pending) => void
  factsClock?: (busy: boolean) => void
  open?: (game: string, bundle?: SandboxConfig["bundle"]) => Effect.Effect<Sandbox, SandboxError, Scope.Scope>
  // Another model for the library notes. It gets its own session and the
  // job record, never the coding conversation.
  writeUpModel?: string; writeUpScript?: Script
  reviewerModel?: string; writeUpMs?: number; shared?: SharedGame; commit?: string
  releaseVersion?: Effect.Effect<void>
  imported?: { patch: string; note: string; from?: string; fact?: string; allow?: Approval; takeout?: Takeout; support?: string; repair?: boolean; code_right?: boolean; code_gain?: boolean; extracted?: boolean; factsRetry?: boolean; settledJob?: string; reviewFrames?: boolean; reviewRetry?: boolean }
}
const libraryTools = ["library", "save_lesson", "set_fact", "link_subjects", "request_follow_up"]
const diff = Schema.StructWithRest(Schema.Struct({
  function: Schema.String, unit: Schema.String, source: Schema.String, score: Schema.Number, rows: diffRows, stack_only: Schema.optionalKey(Schema.Boolean)
}), [Schema.Record(Schema.String, Schema.Unknown)])

export const work = Effect.fn("engine.work")(function* (
  job: Job, id: string, journal: Journal, defaults: WorkerConfig, pauseQueue: (down: boolean) => void,
  script?: Script, scriptedReviewer?: Reviewer, scriptedSecond?: Reviewer
) {
  const model = job.model ?? defaults.model
  const config = { ...defaults, model, ...(job.model && { contextWindow: contextFor(model) }), thinking: job.effort ?? defaults.thinking }
  const host = yield* AgentHost
  if (config.imported?.repair && config.imported.extracted === undefined && !config.imported.support && !config.imported.settledJob)
    return yield* new WorkerError({ message: "A shared repair import needs support." })
  const codingScope = yield* Scope.fork(yield* Effect.scope)
  let active = yield* Scope.fork(codingScope)
  if (config.releaseVersion) yield* Scope.addFinalizer(active, config.releaseVersion)
  if (!config.imported && config.model.startsWith("gpt-") && config.thinking === "max")
    return yield* new WorkerError({ message: "Codex workers cannot use max effort. Choose xhigh or lower." })
  if (config.imported?.takeout) {
    const { takeout, patch, note } = config.imported
    if (!config.shared) return yield* new WorkerError({ message: "Audit removals need the shared game." })
    journal.event(id, "import", { note, patch, takeout })
    const check = { status: "passed" as const, reasons: [], patch, score_before: null, score_after: null, takeout,
      review: { verdict: "natural", by: "audit", why: takeout.reason, lines: [] } }
    const built = yield* config.shared.integrate({ job: id, unit: job.unit, symbol: job.symbol, patch }, check)
    if ("reason" in built) {
      const refused: Check = { ...check, status: "rejected", reasons: [built.detail ?? built.reason] }
      journal.event(id, "check", refused)
      return { status: "rejected", stoppedBy: built.reason, check: refused }
    }
    if (!built.auditProof) return yield* new WorkerError({ message: "Missing audit proof." })
    const { before, after, falls, parent } = built.auditProof
    const saved: Check = { ...check, fresh: true, integrated: built.revision,
      commit: parent, score_before: before, score_after: after, falls }
    return { status: "passed", stoppedBy: "taken out by the audit", check: saved }
  }
  const probe = (box: Sandbox) => Effect.gen(function* () {
    const support = yield* box.exec(["sh", "-ec", `
      if test -x /opt/gc/accessor; then echo accessor; fi
      /opt/gc/gc check --help
    `])
    if (!support.includes("--parts") || !support.includes("parts_measured"))
      return yield* new WorkerError({ message: "Update gc. This image cannot measure frame parts." })
    return support
  })
  const incoming = config.imported
  const evidence = incoming && incoming.extracted === undefined
    ? yield* importLog(journal.db, incoming.fact, incoming.settledJob ?? (incoming.factsRetry || incoming.reviewRetry || incoming.reviewFrames !== undefined ? incoming.from : undefined))
    : {}
  if (incoming) {
    const { note, patch, allow, support, repair, code_right, code_gain } = incoming
    journal.event(id, "import", { note, patch, allow, support, repair, code_right, code_gain, ...evidence })
  }
  const triesDirectory = yield* logDirectory(journal.db, evidence)
  let privateCheck = !!config.imported
  const open = (version: Pick<SandboxConfig, "game" | "bundle">) => Effect.gen(function* () {
    const box = yield* (config.open && !privateCheck ? config.open(version.game ?? "", version.bundle)
      : sandbox({ ...config, ...version, triesDirectory, profile: privateCheck ? "build" : "worker" }))
    return { box, support: yield* probe(box) }
  })
  let base = config.game
  let { box, support } = yield* open(config).pipe(Scope.provide(active))
  journal.event(id, "container", { name: box.name })
  const raw = yield* box.gc(["diff", ...targetArgs(job)])
  let first = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(diff))(raw)
  if (first.unit !== job.unit || first.source !== job.source || first.function !== job.symbol)
    return yield* new WorkerError({ message: `Wrong target. Scorer found ${first.function} in ${first.source}.` })

  journal.event(id, "initial", { score: first.score })
  // Imports have no record of how many edits were tried outside the engine.
  const features = { accessor: support.startsWith("accessor\n"),
    tries: config.imported ? !!config.imported.extracted : support.includes("--tries N") }
  const system = workerPrompt(features)
  const budgetMs = (job.budget_minutes ?? 30) * 60000
  const state: Progress = { features, firstDiff: first.rows, stackOnly: first.stack_only, writing: false, deadline: 0, budgetMs, repeats: 0,
    ...(config.commit && { commit: config.commit }) }
  const refresh = (patch: string) => Effect.gen(function* () {
    // The checked patch is already in memory. Release the box before asking
    // for another so a full pool can always make progress.
    yield* Scope.close(active, Exit.void)
    active = yield* Scope.fork(codingScope)
    const next = yield* config.shared!.checkout.pipe(Scope.provide(active))
    const { box: replacement } = yield* open(next).pipe(Scope.provide(active))
    const raw = yield* replacement.gc(["diff", ...targetArgs(job)])
    const original = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(diff))(raw)
    // A failed three-way merge leaves conflict markers. Where Git cannot
    // merge at all, retain applicable hunks and .rej files for the worker.
    const applied = !patch ? "applied\n" : yield* replacement.exec(["sh", "-c", `
      p=$(mktemp); trap 'rm -f "$p"' EXIT; cat > "$p"
      if git apply --3way "$p" 2>&1; then
        echo applied
      else
        if git diff --quiet && git diff --cached --quiet; then git apply --reject "$p" 2>&1; fi
      fi
      git reset -q
    `], patch)
    base = next.game
    box = replacement
    first = original
    state.firstDiff = original.rows
    state.stackOnly = original.stack_only
    state.commit = next.commit
    state.unchecked = true
    journal.event(id, "container", { name: replacement.name })
    journal.event(id, "version", { commit: next.commit, score: original.score })
    return { box: replacement, applied: applied.slice(0, 3000), clean: applied.endsWith("applied\n") }
  })
  // Repeated retries belong to the same outage until the first complete reply.
  let waitingSince: number | undefined
  function unavailable(down: boolean) {
    if (down) waitingSince ??= Date.now()
    else if (waitingSince !== undefined) {
      state.deadline += Date.now() - waitingSince
      waitingSince = undefined
    }
    pauseQueue(down)
  }
  const reviewModel = config.reviewerModel ?? defaultReviewer
  const stage = (clean: Sandbox, patch: string) => Effect.gen(function* () {
    const script = yield* Effect.tryPromise(() => Bun.file(import.meta.dir + "/measure/build.py").text())
    const staged = yield* clean.exec(["python3", "-IS", "-c", script], JSON.stringify({ mode: "stage", patch }))
    const { reason } = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(
      Schema.Struct({ reason: Schema.optionalKey(Schema.String) })))(staged)
    if (reason) return yield* new WorkerError({ message: reason })
  })
  const recheck = (patch: string, args: string[], stock = false, gain = false) => Effect.gen(function* () {
    if (!base) return yield* new WorkerError({ message: "Missing pinned game" })
    const clean = yield* sandbox({ game: base, image: config.image, commandSeconds: config.commandSeconds, triesDirectory })
    yield* probe(clean)
    yield* stage(clean, patch)
    const checked = yield* clean.gc(stock ? [...args, "--parts"] : args)
    if (!stock) return checked
    const script = yield* Effect.tryPromise(() => Bun.file(import.meta.dir + "/measure/build.py").text())
    const result = JSON.parse(checked)
    const raw = yield* clean.exec(["python3", "-IS", "-c", script],
      JSON.stringify({ mode: "stock-diff", symbol: job.symbol, unit: job.unit, gain,
        code_errors_before: result.code_errors_before, code_errors_after: result.code_errors_after }), 300)
    const actual = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(diff))(raw)
    const confirmed = actual.score === result.score_after
    return JSON.stringify({ ...result, stack_only: actual.stack_only && confirmed,
      gain: gain && confirmed && actual.before === result.score_before ? actual.gain ?? undefined : undefined })
  }).pipe(Effect.scoped)
  const clean: Reviewer = async () => ({
    text: JSON.stringify({ verdict: "natural", lines: [], why: "Scripted clean match." }),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  })
  const reader = (model: string): Reviewer => cliReviewer({
    model, effort: reviewerEffort(model), host,
    prompt: reviewPrompt, tools: () => reviewTools,
    reply: () => unavailable(false),
    retry(attempt, ms) {
      unavailable(true)
      journal.event(id, "review-retry", { attempt, ms })
    }
  })
  const reviewer = script ? scriptedReviewer ?? clean : reader(reviewModel)
  const second = script ? scriptedSecond ?? clean : reader(secondModel)
  // An extracted repair runs in a child job while the parent's CLI waits.
  // Pause that same coding clock for both attempts, including box cleanup.
  let measuringSince: number | undefined
  const factsClock = config.factsClock ?? ((busy: boolean) => {
    if (busy) measuringSince = Date.now()
    else if (measuringSince !== undefined) {
      state.deadline += Date.now() - measuringSince
      measuringSince = undefined
    }
  })
  const extract = repairSearch(job.source)
  // Keep each publication under its own job. The worker still owns its
  // original session, reservation, private edits and coding deadline.
  const tryRepair = (changes: string, note: string, whole?: boolean): Effect.Effect<{ job: string; rest: string } | undefined, unknown> =>
    Effect.gen(function* () {
      if (!config.shared || config.imported) return
      const target = { unit: job.unit, symbol: job.symbol, source: job.source }
      const shared = config.shared
      return yield* extract(changes, shared.latest, patch => Effect.gen(function* () {
        const { id: child, snapshot } = yield* shared.dispatch({ ...target, origin: "shared repair", from: id, note })
        const candidate = { ...config, ...snapshot, factsClock, imported: { patch, note, repair: true, extracted: features.tries } }
        const result = yield* work(target, child, journal, candidate, unavailable, script && [], scriptedReviewer, scriptedSecond)
          .pipe(Effect.provideService(AgentHost, host))
        if (result.status === "held") state.stop = "repair-held"
        return { job: child, check: result.check }
      }).pipe(Effect.scoped), whole)
    })
  const { customTools, reviewTools, checkFinish, checkGain } = tools(job, id, journal, box, state, reviewer, unavailable, {
    second,
    sourceReview: !!base && support.includes("--source-review") && !config.imported?.repair && !config.imported?.allow &&
      !config.imported?.code_right && !config.imported?.code_gain,
    ...(config.imported?.settledJob && { settlement: { job: config.imported.settledJob,
      patch: config.imported.patch, reason: config.imported.note } }),
    ...(config.shared && { shared: config.shared, refresh }),
    ...(config.imported?.reviewFrames && { reviewFrames: config.imported.patch }),
    ...(config.imported?.reviewRetry && { retryPatch: config.imported.patch }),
    ...(config.imported?.allow && { allow: config.imported.allow }),
    ...(config.imported?.support && { importSupport: config.imported.support }),
    ...(config.imported?.repair && { repair: true }),
    ...(config.shared && (!config.imported || config.imported.code_right || config.imported.code_gain) &&
      { partial: !config.imported ? "auto" as const : config.imported.code_gain ? "code_gain" as const : "code_right" as const }),
    ...(!config.imported && config.shared && { tryRepair }),
    logArgs: logArgs(evidence), recheckPatch: recheck, verifyMatch: !!config.shared && !config.imported,
    facts: check => Effect.gen(function* () {
      if (script && (!base || !config.factsTool)) return yield* scriptedFacts()
      if (!base || !config.factsTool || config.factsTool === "false") return
      factsClock(true)
      return yield* measureFacts(job, id, journal, config.image, base, config.factsTool, check, state.commit)
        .pipe(Effect.ensuring(Effect.sync(() => factsClock(false))))
    })
  })
  journal.event(id, "reviewer", script ? { model: "script" } : { model: reviewModel, prompt: reviewPrompt })
  const stoppedForHold = () => state.stop === "held" || state.stop === "repair-held"
  const held = { status: "held", stoppedBy: "held", check: undefined }
  if (config.imported) {
    const { patch, note } = config.imported
    const applied = yield* (config.imported.repair || config.imported.code_right || config.imported.code_gain || config.imported.allow ? stage(box, patch)
      : box.exec(["sh", "-ec", "git apply --3way - && git reset -q"], patch)).pipe(Effect.result)
    if (applied._tag === "Failure") {
      journal.event(id, "import-error", applied.failure.message)
      return { status: "rejected", stoppedBy: "conflict", check: undefined }
    }
    yield* checkFinish(note, true, true)
    if (state.retryRepair && !config.imported.factsRetry && !config.imported.reviewRetry) {
      const retry = { unit: job.unit, symbol: job.symbol, source: job.source,
        imported: { ...config.imported, from: id, factsRetry: true } }
      if (config.batchRetry) config.batchRetry(retry)
      else requeueRepair(journal.db, retry)
    }
    if (state.stop === "held") return held
    if (state.reviewerError) return yield* new WorkerError({ message: state.reviewerError })
    const status = state.clue ? "clue" : state.best ? "passed" : state.check?.status ?? "rejected"
    return { status, stoppedBy: state.frameLeft ? "frame-only" : status, check: state.clue ? undefined : state.best ?? state.check }
  }
  const history = journal.history(job)
  let guidance = ""
  if (config.search !== false && config.shared && first.score < 100) {
    guidance = yield* search(job, id, journal, () => box, config.commit, claim => Effect.gen(function* () {
      const response = yield* checkFinish(claim, false, true, "search")
      const reason = typeof response === "string" ? response :
        "why" in response && typeof response.why === "string" ? "Reviewer: " + response.why +
          ("hint" in response && response.hint ? "\nHint: " + response.hint : "") :
        "reason" in response && typeof response.reason === "string" ? "Shared game: " + response.reason :
        "reasons" in response && Array.isArray(response.reasons) ? response.reasons.join(" ") : ""
      return { solved: !!state.best?.integrated, reason }
    }))
    if (state.reviewerError) return yield* new WorkerError({ message: state.reviewerError })
    if (state.stop === "held") return held
    if (state.best?.integrated) return { status: "passed", stoppedBy: "search", origin: "search", check: state.best }
    if (state.stop) return { status: state.stop, stoppedBy: state.stop, check: state.check }
  }
  const session = yield* Effect.acquireRelease(Effect.tryPromise({
    try: () => conversation(host, { ...config, prompt: system, ...(script && { script }) }),
    catch: cause => new WorkerError({ message: "Cannot open CLI session", cause })
  }), session => Effect.promise(session.close))
  const log = observe(journal, id, config, customTools, system)
  const converse = (cli: typeof session, log: ReturnType<typeof transcript>, offered: Tool[]) => (text: string) => Effect.gen(function* () {
    log.user(text)
    // Effect interrupts the wait immediately. Join the aborted child and all
    // in-flight tool callbacks before changing phase or closing the sandbox.
    const control = new AbortController()
    const running = cli.turn(text, {
      tools: offered, execute: async (tool, args, signal) => {
        const result = await log.execute(tool, args, signal)
        if (stoppedForHold()) control.abort()
        return result
      }, stopAtContext: !state.writing,
      retry(attempt, ms) {
        unavailable(true)
        journal.event(id, "retry", { attempt, ms })
      },
      reply(message) {
        unavailable(false)
        log.reply(message)
      }
    }, control.signal)
    return yield* Effect.tryPromise({
      try: () => running, catch: cause => new WorkerError({ message: "CLI turn failed", cause })
    }).pipe(Effect.ensuring(Effect.promise(async () => {
      control.abort()
      await running.catch(() => {})
      unavailable(false)
    })))
  })
  const prompt = converse(session, log, customTools)

  const earlier = journal.earlier(job)
  const initial = `Match ${job.symbol} in ${job.source}.
Name your idea before testing. Keep partial gains. Finish when matched, out of ideas or left with only an unexplained frame difference. Fix rejected edits and try again.
First diff: ${JSON.stringify(first)}
Library: ${JSON.stringify(journal.library(job.symbol))}
Already tried: ${JSON.stringify(history)}${earlier && earlier.score > first.score
    ? "\nBest earlier patch, " + earlier.score + "%, not applied:\n" + earlier.patch : ""}${guidance ? "\n" + guidance : ""}`
  state.deadline = Date.now() + budgetMs
  // A check that reached 100% before the deadline gets a verdict even during an outage.
  const deadline = Effect.gen(function* () {
    for (;;) {
      const remaining = state.deadline - Date.now()
      if (remaining > 0) yield* Effect.sleep(remaining)
      else if (state.reviewing || measuringSince !== undefined || waitingSince !== undefined) yield* Effect.sleep(100)
      else break
    }
    state.stop ??= "timeout"
  })
  const coding = Effect.gen(function* () {
    for (const text of [initial, "Test an idea or call finish."]) {
      const response = yield* prompt(text).pipe(Effect.result)
      if (stoppedForHold()) return
      if (response._tag === "Failure") {
        // A CLI can die after editing the checkout but before calling finish.
        // Use the same real check and reviewer. Never promote a search score.
        journal.event(id, "error", response.failure.message)
        if (state.unchecked) yield* checkFinish("CLI stopped after editing.", true, true)
        if (!state.best && !state.clue && !state.stop) return yield* response.failure
        state.stop ??= state.clue ? "clue" : "passed"
        return
      }
      const turn = response.success
      if (state.stop) return
      // Independent evidence can justify another edit in this turn. Never
      // resume the worker just to close a frame with no such evidence.
      if (state.frameLeft && !state.unchecked) { state.stop = "frame-only"; return }
      // A reviewer can finish between deadline checks. Never give a late
      // verdict another coding turn or run the final check a second time.
      if (Date.now() >= state.deadline) { state.stop = "timeout"; return }
      if (turn.full) { state.stop = "context"; return }
      if (state.best && !state.clue && !state.refused && !state.unchecked) { state.stop = "passed"; return }
      if (text !== initial) {
        yield* checkFinish(turn.text, true, true)
        state.stop ??= state.clue ? "clue" : state.best ? "passed" : "nothing"
      }
    }
  })
  yield* Effect.raceFirst(coding, deadline)
  if (state.unchecked && (state.stop === "timeout" || state.stop === "context")) {
    const stop = state.stop
    delete state.stop // Allow the reviewer to inspect the checkout during the final check.
    yield* checkFinish("Coding limit reached after editing.", true, true)
    if (!stoppedForHold()) state.stop = stop
  }
  const saved = state.best
  if (!stoppedForHold() && !state.reviewerError && config.shared && saved && !saved.integrated && !saved.stack_only &&
      saved.score_after !== null && saved.score_after < 100 && saved.patch && !saved.falls?.length) {
    const stop = state.stop
    yield* Scope.close(active, Exit.void)
    active = yield* Scope.fork(codingScope)
    const next = yield* config.shared.checkout.pipe(Scope.provide(active))
    // Any retry after a concurrent publication also stays in the private builder.
    privateCheck = true
    const { box: clean } = yield* open(next).pipe(Scope.provide(active))
    if (next.commit !== state.commit) {
      const raw = yield* clean.gc(["diff", ...targetArgs(job)])
      const original = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(diff))(raw)
      state.firstDiff = original.rows
      state.stackOnly = original.stack_only
    }
    const applied = yield* stage(clean, saved.patch).pipe(Effect.result)
    if (applied._tag === "Success") {
      base = next.game
      state.commit = next.commit
      delete state.stop
      yield* checkGain(clean)
      if (!state.stop && stop) state.stop = stop
    } else journal.event(id, "check", { reason: "Best saved patch on the current game.", commit: next.commit,
      score_before: null, score_after: null, patch: saved.patch, status: "rejected", reasons: [applied.failure.message] })
  }
  if (state.stop === "held") return held
  if (state.stop === "repair-held") return { status: state.best ? "passed" : "nothing", stoppedBy: state.stop, check: state.best }
  if (state.reviewerError) return yield* new WorkerError({ message: state.reviewerError })
  if (!state.stop) return yield* new WorkerError({ message: "Coding ended without a finish." })
  // Ending podman exec on the host can leave its guest command running.
  // Force-remove the container and its copy before any library writes.
  yield* Scope.close(codingScope, Exit.void)
  state.writing = true
  const clue = state.best?.integrated || state.best?.score_after === 100 ? undefined : state.clue
  const outcome = state.best?.code_gain && state.best.integrated ? "Better code, not finished. The shared game now contains this patch."
    : state.best?.code_right && state.best.integrated ? "Code right, stack open. The shared game now contains this patch."
    : clue ? `A nudge is a clue only. ${clue.why} ${state.best ? "Best clean patch: " + state.best.score_after + "%." : "No accepted patch."}`
    : state.stop === "frame-only" && state.best ? `Saved a frame-only partial at ${state.best.score_after}%. Say what evidence is missing.`
    : state.best ? `Final check passed. Best saved patch: ${state.best.score_before}% to ${state.best.score_after}%.`
    : state.stop === "nothing" ? `No gain over ${first.score}%.`
    : `${state.stop === "context" ? "Context" : "Time"} limit reached. No accepted patch. ${state.check?.reasons.join(" ") ?? ""}`
  journal.event(id, "write-up", outcome)
  const writerModel = config.writeUpModel
  const written = yield* (!writerModel || writerModel === config.model || (script && !config.writeUpScript)
    ? prompt(writeUp(outcome))
    : Effect.gen(function* () {
      const writer = { model: writerModel, thinking: reviewerEffort(writerModel), contextWindow: contextFor(writerModel) }
      const notes = yield* Effect.acquireRelease(Effect.tryPromise({
        try: () => conversation(host, { ...writer, prompt: writerPrompt, ...(config.writeUpScript && { script: config.writeUpScript }) }),
        catch: cause => new WorkerError({ message: "Cannot open write-up session", cause })
      }), notes => Effect.promise(notes.close))
      journal.event(id, "writer", { ...writer, prompt: writerPrompt })
      const library = customTools.filter(tool => libraryTools.includes(tool.name))
      return yield* converse(notes, transcript(journal, id, writer), library)(
        handOver(outcome, { unit: job.unit, symbol: job.symbol, source: job.source, ...journal.record(id) }))
    }).pipe(Effect.scoped)).pipe(Effect.timeout(config.writeUpMs ?? 300000), Effect.result)
  if (written._tag === "Failure")
    journal.event(id, "write-up-error", written.failure._tag === "TimeoutError" ? "Write-up timed out." : written.failure.message)
  return { status: clue ? "clue" : state.best ? "passed" : state.stop, stoppedBy: state.stop,
    check: state.best ?? (clue ? undefined : state.check) }
}, Effect.scoped, (task, _job, id, journal) => task.pipe(Effect.onExit(exit => Effect.sync(() => {
  if (Exit.isSuccess(exit)) journal.end(id, exit.value.status, exit.value)
  else {
    const error = Cause.pretty(exit.cause)
    journal.event(id, "error", error)
    journal.end(id, Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "failed", { error })
  }
}))))
