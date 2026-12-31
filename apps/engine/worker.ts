import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type AgentSession
} from "#pi/session"
import type { FauxResponseStep } from "#pi/model"
import { Cause, Data, Effect, Exit, Schema } from "effect"
import { provider, retryGateway, type ModelConfig } from "./model"
import { system, writeUp } from "./prompt"
import { targetArgs, type Job } from "./queue"
import { defaultReviewer, diffRows, inspection, question, reviewerEffort, type Reviewer } from "./review"
import { cliReviewer } from "./review-cli"
import { sandbox, type SandboxConfig } from "./sandbox"
import type { Journal } from "./store"
import { callbacks, tools, type Progress } from "./tools"

export class WorkerError extends Data.TaggedError("WorkerError")<{ message: string; cause?: unknown }> {}

function observe(session: AgentSession, journal: Journal, id: string) {
  const started = new Map<string, number>()
  journal.event(id, "system", session.systemPrompt)
  journal.event(id, "model", { model: session.model?.id, thinking: session.thinkingLevel })
  session.subscribe(event => {
    switch (event.type) {
      case "message_end": {
        const m = event.message
        journal.event(id, "message", m, m.role === "assistant" ? m.usage.totalTokens : 0)
        break
      }
      case "tool_execution_start":
        started.set(event.toolCallId, Date.now())
        journal.event(id, "call", event)
        break
      case "tool_execution_end":
        journal.event(id, "answer", {
          name: event.toolName, id: event.toolCallId, ms: Date.now() - (started.get(event.toolCallId) ?? Date.now()),
          text: event.result.content?.[0]?.text ?? "", error: event.isError
        })
        started.delete(event.toolCallId)
    }
  })
}

function prompt(session: AgentSession, text: string) {
  return Effect.tryPromise({
    try: () => session.prompt(text, { expandPromptTemplates: false }),
    catch: cause => new WorkerError({ message: "Pi prompt failed", cause })
  }).pipe(
    Effect.onInterrupt(() => Effect.promise(() => session.abort())),
    Effect.andThen(() => {
      const last = session.messages.at(-1)
      return last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted")
        ? Effect.fail(new WorkerError({ message: last.errorMessage ?? last.stopReason }))
        : Effect.void
    })
  )
}

export type WorkerConfig = SandboxConfig & ModelConfig & { reviewerModel?: string }
const diff = Schema.StructWithRest(Schema.Struct({
  function: Schema.String, unit: Schema.String, source: Schema.String, score: Schema.Number, rows: diffRows
}), [Schema.Record(Schema.String, Schema.Unknown)])

export const work = Effect.fn("engine.work")(function* (
  job: Job, id: string, journal: Journal, config: WorkerConfig, unavailable: (down: boolean) => void,
  script?: FauxResponseStep[], scriptedReviewer?: Reviewer
) {
  const box = yield* sandbox(config)
  journal.event(id, "container", { name: box.name })
  const raw = yield* box.gc(["diff", ...targetArgs(job)])
  const first = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(diff))(raw)
  if (first.unit !== job.unit || first.source !== job.source || first.function !== job.symbol)
    return yield* new WorkerError({ message: `Wrong target. Scorer found ${first.function} in ${first.source}.` })

  journal.event(id, "initial", { score: first.score })
  const budgetMs = (job.budget_minutes ?? 30) * 60000
  const state: Progress = { firstDiff: first.rows, writing: false, deadline: 0, budgetMs, repeats: 0 }
  const reviewModel = config.reviewerModel ?? defaultReviewer
  const reviewer = script ? scriptedReviewer ?? (async () => ({
    text: JSON.stringify({ verdict: "natural", lines: [], why: "Scripted clean match." }),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  })) : cliReviewer({
    model: reviewModel, effort: reviewerEffort(reviewModel), image: config.image, game: box.dir,
    prompt: question + "\n" + inspection
  })
  const { customTools, checkFinish } = tools(job, id, journal, box, state, reviewer, unavailable)
  const session = yield* Effect.acquireRelease(Effect.tryPromise({
    try: async () => {
      const settingsManager = SettingsManager.inMemory({
        cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false, provider: { maxRetries: 0 } }
      })
      const resourceLoader = new DefaultResourceLoader({
        cwd: "/work", agentDir: "/work/.pi", settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
        noThemes: true, noContextFiles: true, systemPromptOverride: () => system, appendSystemPromptOverride: () => []
      })
      await resourceLoader.reload()
      const { session } = await createAgentSession({
        cwd: "/work", ...await provider(config, script), thinkingLevel: config.thinking,
        sessionManager: SessionManager.inMemory("/work"), settingsManager, resourceLoader,
        noTools: "builtin", tools: customTools.map(tool => tool.name), customTools
      })
      return session
    },
    catch: cause => new WorkerError({ message: "Cannot open Pi session", cause })
  }), session => Effect.sync(() => session.dispose()))

  observe(session, journal, id)
  journal.event(id, "reviewer", { model: script ? "script" : reviewModel })
  retryGateway(session, unavailable, (attempt, ms) => journal.event(id, "retry", { attempt, ms }))
  let reminded = false
  const finish = session.agent.finishTurn
  session.agent.finishTurn = async (turn, signal) => {
    const decision = await finish?.(turn, signal)
    if (state.writing) return decision ?? undefined
    if (!state.stop && Date.now() >= state.deadline) state.stop = "timeout"
    if (!state.stop && (session.getContextUsage()?.percent ?? 0) >= 75) state.stop = "context"
    // Continuing without new input can repeat a sign-off for the rest of the budget.
    if (!state.stop && !turn.toolResults.length && turn.message.stopReason !== "error" && turn.message.stopReason !== "aborted") {
      if (state.clue || state.best) state.stop = state.clue ? "clue" : "passed"
      else if (!reminded) {
        reminded = true
        await session.steer("Test an idea or call finish.")
      } else {
        const claim = turn.message.content.flatMap(part => part.type === "text" ? [part.text] : []).join(" ")
        await callbacks.runPromise(checkFinish(claim, true), signal ? { signal } : {})
        state.stop ??= state.best ? "passed" : "nothing"
      }
    }
    return { action: state.stop ? "end" : "continue" }
  }

  const initial = `Match ${job.symbol} in ${job.source}.
Name your idea before testing. Keep partial gains and continue. Finish only when matched or out of ideas. Fix rejected edits and try again.
First diff: ${JSON.stringify(first)}
Library: ${JSON.stringify(journal.library(job.symbol))}
Already tried: ${JSON.stringify(journal.history(job))}`
  state.deadline = Date.now() + budgetMs
  // A check that reached 100% before the deadline gets a verdict even during an outage.
  const deadline = Effect.gen(function* () {
    yield* Effect.sleep(budgetMs)
    while (state.reviewing) yield* Effect.sleep(100)
    state.stop ??= "timeout"
  })
  yield* Effect.raceFirst(prompt(session, initial), deadline)
  if (state.reviewerError) return yield* new WorkerError({ message: state.reviewerError })
  if (!state.stop) return yield* new WorkerError({ message: "Coding ended without a finish." })
  state.writing = true
  const clue = state.best?.score_after === 100 ? undefined : state.clue
  const outcome = clue ? `A 100% nudge is a clue only. ${clue.why} ${state.best ? "Best clean patch: " + state.best.score_after + "%." : "No accepted patch."}`
    : state.best ? `Final check passed. Best saved patch: ${state.best.score_before}% to ${state.best.score_after}%.`
    : state.stop === "nothing" ? `No gain over ${first.score}%.`
    : `${state.stop === "context" ? "Context" : "Time"} limit reached. No accepted patch. ${state.check?.reasons.join(" ") ?? ""}`
  journal.event(id, "write-up", outcome)
  yield* prompt(session, writeUp(outcome))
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
