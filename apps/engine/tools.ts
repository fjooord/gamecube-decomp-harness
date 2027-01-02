import { byPlace, checkFacts, forJudge, frameCoverageGap, impactRows, incomplete, unsupportedEdits, type Report } from "./facts"
import { diffArgs, impactArgs, impactDescription, impactPage } from "./inspection"
import { Value } from "typebox/value"
import type { Approval, Takeout } from "./jobs"
import { inspectionTools, type Tool } from "./mcp"
import { Type as T, type Static, type TSchema } from "typebox"
import { Effect, Layer, ManagedRuntime, Schema } from "effect"
import { targetArgs, type Job } from "./queue"
import { decisionFields, reviewInput, type Input, type Reviewer, type Verdict } from "./review"
import { reviewPair, sameEdits } from "./pair"
import { frameParts, measuredParts } from "./frame-parts"
import type { Sandbox } from "./sandbox"
import type { Journal } from "./store"
import type { Related } from "./related"
import type { SharedGame } from "./measure"
import { annotate, summarize } from "./measure/origin"
import { assessRepair, codeGains, countGains, differentFalls, allRepaired, repairedFacts } from "./repair"

const text = T.String({ minLength: 1 })
const subject = T.Union([T.Object({ target_stable_key: text }), T.Object({ entity_locator: text })])
const choice = (...values: string[]) => T.Union(values.map(value => T.Literal(value)))
const kind = choice("pr", "discord", "attempt", "wiki", "code")
const lesson = T.Object({ test_ids: T.Array(text, { minItems: 1 }), observation: text, reusable_when: text })
const fact = T.Object({
  subject, type: choice("purpose", "inferred_name", "inferred_type", "data_flow", "state_behavior", "game_mapping"),
  op: choice("write", "clear"), value: T.String(), rationale: text, confidence: T.Number({ minimum: 0, maximum: 0.99 }),
  evidence: T.Array(T.Object({ kind, locator: text, why: text }), { minItems: 1 })
})
const link = T.Object({
  from: subject, to: T.Object({ entity_locator: text }),
  role: choice("implements", "exhibits", "uses", "reads", "writes", "parameter", "typed_as", "related"),
  why: text, kind, locator: text
})
const batch = T.Object({
  idea: T.Optional(T.String({ description: "Required. Name the idea before testing it." })),
  expect: text, variants: T.Array(T.Object({ id: text, edits: T.Array(T.Object({
    path: text, old: T.String(), new: T.String()
  }), { minItems: 1 }) }), { minItems: 1 })
})

const extra = [Schema.Record(Schema.String, Schema.Unknown)] as const
const accessorArgs = T.Object({
  member: T.String({ pattern: "^(?:[A-Za-z_][A-Za-z0-9_]*::)*[A-Za-z_][A-Za-z0-9_]*$", maxLength: 256 }),
  accessor: T.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$", maxLength: 128 })
}, { additionalProperties: false })
const movement = Schema.Array(Schema.Struct({
  unit: Schema.String, function: Schema.String, from: Schema.Number, to: Schema.Number, frame_only: Schema.Boolean
}))
const accessorResult = Schema.fromJsonString(Schema.Struct({
  verdict: Schema.String, text: Schema.String, patch: Schema.String,
  better: movement, worse: movement, for: movement, against: movement
}))
const results = Schema.Struct({
  results: Schema.Array(Schema.StructWithRest(Schema.Struct({
    id: Schema.String, score: Schema.NullOr(Schema.Number), error: Schema.NullOr(Schema.String), ms: Schema.Number,
    patch: Schema.NullOr(Schema.String),
    error_kind: Schema.NullOr(Schema.Literals(["edit", "compile"])),
    decided_by: Schema.NullOr(Schema.Literals(["blood", "real"]))
  }), extra))
})
const check = Schema.StructWithRest(Schema.Struct({
  parts_measured: Schema.optionalKey(Schema.Boolean), frame_parts: Schema.optionalKey(frameParts), parts: Schema.optionalKey(measuredParts),
  gain: Schema.optionalKey(Schema.Struct({ bytes: Schema.Int, before: Schema.Int, after: Schema.Int })),
  status: Schema.Literals(["nothing", "passed", "rejected"]), reasons: Schema.Array(Schema.String),
  warnings: Schema.optionalKey(Schema.Array(Schema.String)), evidence: Schema.optionalKey(Schema.Array(Schema.String)),
  falls: Schema.optionalKey(Schema.Array(Schema.StructWithRest(Schema.Struct({
    unit: Schema.String, function: Schema.String, from: Schema.Number, to: Schema.Number, bytes: Schema.Number,
    change: Schema.optionalKey(Schema.Literals(["frame", "code"]))
  }), extra))),
  score_before: Schema.NullOr(Schema.Number), score_after: Schema.NullOr(Schema.Number), patch: Schema.String
}), extra)
export type Check = typeof check.Type & { readonly allow?: Approval; readonly takeout?: Takeout }
export type Progress = {
  features?: { accessor: boolean; tries: boolean }
  firstDiff: Input["firstDiff"]; stackOnly?: boolean | undefined; commit?: string; refused?: boolean
  writing: boolean; unchecked?: boolean; frameLeft?: boolean; check?: Check; best?: Check; bestReason?: string; stop?: string
  retryRepair?: boolean; reviewing?: boolean; clue?: Verdict & { patch: string }; reviewerError?: string
  budgetMs: number; deadline: number; repeats: number
}

// Only a real accepted check can replace the patch delivered to the lead.
export function finish(state: Progress, result: Check, now: number, stackOnly: boolean, exhausted = false) {
  state.check = result
  state.frameLeft = false
  if (result.status === "rejected") {
    state.repeats = 0
    return result
  }
  if (result.status === "passed" && result.score_after !== null) {
    if (result.integrated && (result.code_right || result.code_gain)) {
      state.best = result
      state.stop = "passed"
      return { ...result, message: result.code_gain ? "Better code, not finished." : "Code right, stack open. The patch entered the shared game." }
    }
    const improved = result.score_after > (state.best?.score_after ?? -1)
    if (improved) state.best = result
    state.repeats = improved ? 0 : state.repeats + 1
    if (result.score_after < 100 && stackOnly) {
      state.frameLeft = true
      if (exhausted || now >= state.deadline) state.stop = "frame-only"
      return { ...result, best_score: state.best?.score_after,
        message: "Only the stack frame differs. Stop here unless you can explain a natural change to the game code. Check the source, callers or map. Never add padding to close a frame." }
    }
    if (result.score_after < 100 && !exhausted && state.deadline - now > state.budgetMs / 3 && state.repeats < 2) {
      return { ...result, best_score: state.best?.score_after,
        message: "Your best accepted patch is saved. You can continue working toward 100%." }
    }
  }
  state.stop = result.status
  return result
}

const edit = `import sys,json,pathlib
args = json.load(sys.stdin)
path = pathlib.Path(args["path"])
s = path.read_text()
if s.count(args["old"]) != 1: sys.exit("Expected exactly one match.")
path.write_text(s.replace(args["old"], args["replacement"]))
print("Updated", path)`

// MCP callbacks share one runtime. Pass turn cancellation through to sandbox exec.
export const callbacks = ManagedRuntime.make(Layer.empty)
type Recheck = (patch: string, args: string[], stock?: boolean, gain?: boolean) => Effect.Effect<string, unknown>

// A worker can replace its own scorer and omit a frame part. Recheck
// exact worker submissions in isolation before sending them to the judges.
// Older saved checks remain readable. Only fresh answers can authorize admission.
const currentCheck = check.check(Schema.makeFilter(c =>
  c.status !== "passed" || (c.parts_measured === true && !!c.frame_parts) || "gc did not measure the frame parts."))
const decodeCheck = (raw: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(currentCheck))(raw).pipe(
  Effect.map(({ fresh, integrated, review, support, repair, code_right, code_gain, allow, takeout, origin, source_review, ...scored }) => scored))
function frameVote(result: Check) {
  return result.status === "rejected" && result.reasons.length === 1 &&
    result.reasons[0]!.startsWith("only the stack frame supports ")
}

function confirmed(box: Sandbox, args: string[], target: string[], options: CheckOptions,
  force: boolean, partial?: CheckOptions["partial"]) {
  return Effect.gen(function* () {
    const recheck = options.recheckPatch
    const scored = yield* decodeCheck(yield* box.gc(args))
    const { gain: _untrusted, ...worker } = { ...scored, stack_only: scored.stack_only }
    const gain = partial === "code_gain"
    if (gain && worker.score_after === 100) return { check: { ...worker, status: "rejected" as const,
      reasons: ["Use an exact import for a match."] } }
    // Extraction and repair imports already run the isolated checker on the staged patch.
    if (options.repair || options.allow) return { check: { ...worker, fresh: true } }
    // A worker diff is only a hint. Rebuild the exact text and compare with
    // stock MWCC in a fresh engine box before accepting a partial result.
    if (worker.status === "passed" && worker.score_after !== 100 && worker.stack_only === undefined) {
      const remaining = yield* box.gc(["diff", ...target, "--rows", "1"]).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ stack_only: Schema.Boolean })))),
        Effect.orElseSucceed(() => ({ stack_only: false })))
      worker.stack_only = remaining.stack_only
    }
    const stock = worker.status === "passed" && worker.score_after !== 100 &&
      (gain || partial === "code_right" || (partial === "auto" && worker.stack_only === true && !allRepaired(worker).length))
    // A worker cannot certify its own frame evidence. Rebuild these matches
    // even when the only objection was the compiler's frame vote.
    const exact = worker.score_after === 100 && (((options.verifyMatch || options.sourceReview) && worker.status === "passed") ||
      (options.sourceReview && frameVote(worker)))
    if (!exact && !stock && !force && !worker.falls?.length && !byPlace(worker.evidence)) return { check: worker }
    const verified = recheck && (yield* recheck(worker.patch, args, stock, gain).pipe(Effect.flatMap(decodeCheck), Effect.orElseSucceed(() => undefined)))
    if (!verified || verified.patch !== worker.patch) return { check: {
      status: "rejected" as const, score_before: null, score_after: null, patch: worker.patch,
      reasons: ["Could not confirm this patch in a clean checkout."]
    } }
    const differences = differentFalls(worker.falls, verified.falls ?? [])
    if (differences.length) return { mismatch: true, check: { ...verified, fresh: true, status: "rejected" as const,
      reasons: [...verified.reasons, "The clean check disagrees on the falls of " + differences.join(", ") + "."] } }
    if (stock && verified.status === "passed") {
      const { score_before, score_after } = verified
      const reasons = []
      if (score_before === null || score_after === null || score_after <= score_before || score_after >= 100)
        reasons.push("The target needs a gain below 100%.")
      if (gain) {
        const row = codeGains(verified.better).find(r => r.function === target[1] && r.unit === target[3])
        const proof = verified.gain
        if (!row || !proof || row.from !== score_before || row.to !== score_after ||
            proof.before !== row.code_errors_before || proof.after !== row.code_errors_after ||
            proof.before !== verified.code_errors_before || proof.after !== verified.code_errors_after ||
            proof.before - proof.after < Math.min(3, proof.before / 2))
          reasons.push("The target must remove three code errors outside the stack frame or half when fewer than six remain, with a score gain confirmed by stock MWCC.")
        if (verified.frame_parts?.length)
          reasons.push("Only the frame supports edits at " + verified.frame_parts.map(p => p.file + ":" + p.line).join(", ") + ".")
        if ((Array.isArray(verified.map_errors) && verified.map_errors.length) ||
            [verified.sizes, verified.values].some(rows => Array.isArray(rows) && rows.some(row => row?.state === "lost")))
          reasons.push("A code gain cannot lose a size, value or name.")
      } else if (verified.stack_only !== true) reasons.push("Stock MWCC did not confirm that only the stack differs.")
      if (verified.falls?.length || !Array.isArray(verified.worse) || verified.worse.length)
        reasons.push("A partial result cannot lower any other score, even by a frame change.")
      return { check: { ...verified, fresh: true, ...(reasons.length
        ? { status: "rejected" as const, reasons } : gain ? { code_gain: true } : { code_right: true }) } }
    }
    return { check: { ...verified, fresh: true, ...(!stock && worker.stack_only === true && { stack_only: true }) } }
  })
}

type CheckOptions = {
  related?: Related
  second: Reviewer
  settlement?: { job: string; patch: string; reason: string }
  shared?: Pick<SharedGame, "latest" | "integrate" | "origin">
  refresh?: (patch: string) => Effect.Effect<{ box: Sandbox; applied: string; clean: boolean }, unknown>
  facts?: (check: Check) => Effect.Effect<Report | { failed: string } | undefined>
  recheckPatch?: Recheck
  sourceReview?: boolean
  verifyMatch?: boolean
  reviewFrames?: string
  retryPatch?: string
  allow?: Approval
  logArgs?: string[]
  importSupport?: string
  repair?: boolean
  partial?: "auto" | "code_right" | "code_gain"
  tryRepair?: (patch: string, reason: string, whole?: boolean) => Effect.Effect<{ job: string; rest: string } | undefined, unknown>
}

export function tools(job: Job, id: string, journal: Journal, box: Sandbox, state: Progress,
  reviewer: Reviewer, unavailable: (down: boolean) => void, options: CheckOptions) {
  const { shared, refresh, facts, importSupport } = options
  let partial = options.partial
  let impact: ReturnType<typeof impactRows> | undefined
  const shown = new Set<string>()
  const version = () => state.commit ? { commit: state.commit } : {}
  function tool<P extends TSchema>(phase: "coding" | "writing" | "both", name: string,
    description: string, parameters: P, action: (input: Static<P>) => Effect.Effect<unknown, unknown>) {
    return {
      name, description, inputSchema: parameters,
      async execute(input, signal) {
        if (phase !== "both" && (phase === "writing") !== state.writing)
          return state.writing ? "Coding tools are off during write-up." : "Save library entries during write-up."
        if (state.stop && !state.writing) return "Coding is over."
        if (!Value.Check(parameters, input)) return "Check the required fields and their types."
        if (name === "edit" || name === "bash" || name === "keep_variant") state.unchecked = true
        const value = await callbacks.runPromise(action(input), { signal })
        if (typeof value !== "string") return JSON.stringify(value)
        // Allow room for origin labels. A cut-off diff can hide a symbol or constant.
        const text = state.reviewing && value.length > 29000
          ? value.slice(0, 29000) + "\n[Output truncated. Request fewer rows or a narrower range.]"
          : value.slice(0, 32000)
        if (!shared || !["read", "grep", "diff"].includes(name)) return text
        const path = "path" in input && typeof input.path === "string" ? input.path :
          name === "diff" && !("unit" in input) ? job.source : ""
        return annotate(name, text, shared.origin(state.commit, path, text), state.reviewing ? undefined : shown)
      }
    } satisfies Tool
  }

  const target = targetArgs(job)
  const testAccessor = ({ member, accessor }: Static<typeof accessorArgs>) => Effect.gen(function* () {
    const start = Date.now()
    const answer = yield* box.exec(["/opt/gc/accessor", "--member", member, "--with", accessor], "", 300).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(accessorResult)), Effect.result)
    const tested = { id: accessor, member, accessor, ms: Date.now() - start, error_kind: null, ...version() }
    const idea = `Use ${accessor} for ${member}`, expect = "The accessor holds across the game."
    if (answer._tag === "Failure") {
      const error = answer.failure.message.slice(0, 1000)
      return { id: journal.test(id, idea, expect, null, { ...tested, error, score: null }), error }
    }
    const { patch, ...data } = answer.success
    const change = [...data.better, ...data.worse].find(c => c.unit === job.unit && c.function === job.symbol)
    const result = { ...tested, ...data, error: null, score: change?.to ?? null }
    const test = journal.test(id, idea, expect, patch, result)
    return { id: test, verdict: data.verdict, text: data.text, target: change,
      for: data.for.slice(0, 10), against: data.against.slice(0, 10) }
  })
  const tests = (args: Static<typeof batch>) => Effect.gen(function* () {
    const idea = args.idea?.trim()
    if (!idea) return "Name the idea before testing variants."
    const patches = new Map(args.variants.map(v => [v.id, v.edits]))
    if (patches.size !== args.variants.length) return "Give each variant a different ID."
    const raw = yield* box.gc(["test", ...target, "--batch"], JSON.stringify({ variants: args.variants }))
    const parsed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(results))(raw)
    if (parsed.results.length !== patches.size || new Set(parsed.results.map(r => r.id)).size !== patches.size ||
      parsed.results.some(r => !patches.has(r.id))) return "The scorer returned unexpected variant IDs."
    return { results: parsed.results.map(({ patch, ...r }) => ({
      ...r, variant: r.id, id: journal.test(id, idea, args.expect, patch, { ...r, ...version(), edits: patches.get(r.id)! })
    })) }
  })

  const clues = new Map<string, Verdict>()
  const recheck = Symbol("recheck")
  const checkOnce = (reason: string, out_of_ideas: boolean, terminal: boolean, retry: boolean,
    origin?: "search", reviewFrames?: string) => Effect.gen(function* () {
    const tries = state.features?.tries ? ["--tries", String(journal.tries(job))] : []
    // Imports always have a private engine sandbox. The worker's tool
    // arguments and the scorer response cannot set the lead's claim.
    const support = importSupport ? ["--support", importSupport] : []
    const allow = options.allow
    // Only an import has this private builder. Write anew after any refresh.
    const permit = "/tmp/engine-allow.json"
    if (allow) yield* box.exec(["sh", "-ec", 'umask 077; cat > "$1"', "allow", permit], JSON.stringify(allow.rows))
    const args = ["check", ...target, ...(options.sourceReview ? ["--source-review"] : []), ...tries, ...support, ...(options.logArgs ?? []), ...(allow ? ["--allow", permit] : [])]
    const { check: scored, mismatch } = yield* confirmed(box, args,
      target, options, !retry || !!reviewFrames || !!options.retryPatch, origin ? undefined : partial)
    let result: Check = { ...scored, ...version(), ...(options.sourceReview && scored.score_after === 100 && { source_review: true }), ...(allow && { allow }), ...(origin && { origin }), ...(importSupport && { support: importSupport }) }
    // A lone frame vote is a question for both readers, never permission
    // to skip the clean build, relax a partial or accept a regression.
    if (!mismatch && !allow && !options.repair && result.fresh && result.score_after === 100 &&
        result.parts_measured && result.frame_parts?.length && frameVote(result) &&
        !result.falls?.length && Array.isArray(result.worse) && !result.worse.length &&
        !(Array.isArray(result.map_errors) && result.map_errors.length) &&
        (reviewFrames ? sameEdits(reviewFrames, result.patch) : options.sourceReview))
      result = { ...result, status: "passed", warnings: [...(result.warnings ?? []), ...result.reasons] }
    state.unchecked = false
    state.refused = false
    // Only a private import (including an isolated part of a worker patch)
    // can submit a repair. Never trust flags supplied by a worker's scorer.
    // A supported import can finish its own target as well. In that case
    // review and record the whole patch as an ordinary match.
    const repair = options.repair && !(importSupport && result.score_after === 100)
    const assessment = repair ? assessRepair(result) : undefined
    const proof = assessment?.proof
    if (assessment) {
      result = assessment.proof ? { ...result, fresh: true, repair: true }
        : { ...result, status: "rejected", reasons: [...result.reasons, assessment.reason] }
    }
    if (options.retryPatch && (!sameEdits(options.retryPatch, result.patch) ||
        (result.status === "passed" && result.score_after !== 100 && !proof && !result.code_gain && !result.code_right))) {
      state.refused = true
      state.check = { ...result, status: "rejected", reasons: ["The held edit changed or no longer qualifies for review."] }
      journal.event(id, "check", { reason, ...state.check })
      return state.check
    }
    journal.event(id, "check", { reason, ...result })
    if (mismatch) {
      if (retry && refresh && shared && state.commit && shared.latest() !== state.commit) {
        const moved = yield* refresh(result.patch)
        box = moved.box
        if (moved.clean) return recheck
      }
      state.check = result
      return result
    }
    const whole = result.status === "passed" && !result.falls?.length && allRepaired(result).length > 0
    if (!origin && !options.repair && partial !== "code_gain" && !result.code_right && options.tryRepair && refresh && result.score_after !== 100 &&
        (whole || codeGains(result.better).length) && result.patch) {
      const saved = yield* options.tryRepair(result.patch, reason, whole)
      if (state.stop === "repair-held") return "Coding is over."
      if (saved) {
        const moved = yield* refresh(saved.rest)
        box = moved.box
        state.frameLeft = false
        return { status: "shared repair", job: saved.job, ...version(), applied: moved.applied,
          message: "The shared repair entered the game. Continue on the new base with the remaining edits." }
      }
    }
    if (result.status === "passed" && result.score_after !== null && (result.score_after === 100 || proof || result.code_right === true || result.code_gain === true)) {
      const patch = result.patch
      const notices = result.warnings && { warnings: result.warnings }
      // A repeat of the same clue cannot turn into a match by asking again.
      const previous = clues.get(patch)
      if (previous) {
        state.clue = { ...previous, patch }
        state.stop = "clue"
        return { status: "clue", ...state.clue, ...notices, message: "This is the same clue. Coding is over." }
      }
      state.reviewing = true
      try {
        const before = yield* box.exec(["cat", "--", "build/gc-base/" + job.source])
        const after = yield* box.exec(["cat", "--", job.source])
        const measurement = facts && (yield* facts(result))
        const report = measurement && "scoreAfter" in measurement ? measurement : undefined
        const failure = report ? incomplete(report) : String(measurement?.failed ?? "facts tool disabled")
        if (!report || failure) {
          if (proof) state.retryRepair = true
          state.refused = true
          state.check = { ...result, status: "rejected", reasons: ["Missing review facts: " + failure] }
          journal.event(id, "check", { reason, ...state.check })
          return state.check
        }
        if (result.code_right || result.code_gain) {
          const reasons = unsupportedEdits(report, result.parts)
          if (reasons.length) {
            state.refused = true
            state.frameLeft = false
            state.check = { ...result, status: "rejected", reasons }
            journal.event(id, "check", { reason, ...state.check })
            return state.check
          }
        }
        impact = impactRows(report, result)
        const evidence = { ...forJudge(report, impact), ...checkFacts(result) }
        const input: Input = reviewInput(job, patch, reason, before, after, state.firstDiff, evidence,
          journal.exactTests(id, state.commit), state.stackOnly, result.frame_parts)
        input.coverage = impactPage(impact, {})
        if (allow) input.allow = "The owner allows these falls: " + JSON.stringify(allow) + ". Judge the code by the same rules."
        if (importSupport) input.support = { claim: importSupport, instructions: "Support claimed by the lead, verify it in the tree." }
        const { sizes, values } = repairedFacts(result)
        if ((result.code_right || result.code_gain) && result.parts) {
          input.parts = result.parts
          if (result.code_gain && result.gain) input.codeGain = { ...result.gain,
            description: "Better code, not finished. These counts exclude stack frame errors. Judge every part as strictly as a repair. A stack change gives no support." }
          else input.codeRight = "This result is not exact. A stack argument gives no support here. " +
            "Each part was removed as a unit that compiles. Its proves list names functions with worse code without it." +
            (result.warnings?.length ? " Inspect each scorer warning closely. A warning alone does not prove a fake." : "")
        }
        if (proof) input.repair = { description: "Shared repair below 100%. Judge the whole patch by the same strict rules.",
          functions: countGains(proof), ...(sizes.length && { sizes: sizes.length }),
          ...(values.length && { values: values.length }), scoreAfter: result.score_after }
        const prior = summarize(shared?.origin(state.commit, job.source, JSON.stringify(input)),
          [input.claim, input.before, input.after, importSupport].join("\n"))
        if (prior) input.madeInThisRun = prior
        const response = yield* reviewPair(input, reviewer, options.second, journal, id, result, unavailable,
          options.settlement, result.score_after === 100 ? frameCoverageGap(impact) : undefined
        ).pipe(Effect.result)
        if (response._tag === "Failure") {
          state.stop = "review-error"
          state.reviewerError = response.failure.message
          return state.reviewerError
        }
        const decision = response.success
        journal.event(id, "review", { function: job.symbol, patch, ...version(), ...(origin && { origin }), ...decision })
        if (decision.verdict === "held") {
          state.stop = "held"
          return "Coding is over."
        }
        const { verdict, lines, why } = decision
        const details = { ...decisionFields(decision), lines }
        if (verdict === "nudge") {
          clues.set(patch, details)
          state.clue = { ...details, patch }
          if (out_of_ideas) state.stop = "clue"
          return { status: "clue", ...details, ...notices, message: state.stop ? "Clue saved. Coding is over." :
            result.frame_parts?.length ? "Clue saved. Fix the cited edits and submit the rest." :
            "Clue saved. The rest matches. Remove the forced lines and run why. Find the type, inline, member, order or constant that makes the same compiler choice." }
        }
        if (origin && verdict === "unsure") return { status: "unsure", why }
        result = { ...result, review: details }
        if (shared && verdict === "natural") {
          const began = Date.now()
          const merged = yield* shared.integrate({ job: id, unit: job.unit, symbol: job.symbol, patch }, result, tries)
          if ("reason" in merged) {
            state.refused = true
            state.check = { ...result, status: "rejected", reasons: [merged.detail ?? merged.reason] }
            if (merged.reason === "verification failed") {
              state.stop = "rejected"
              return { status: "rejected", ...merged, ...notices, message: "A clean build failed. Integration is paused. The patch is saved for inspection." }
            }
            const changed = retry && (merged.reason === "review changed patch" || merged.reason === "new frame part")
            const moved = refresh && (!terminal || changed) ? yield* refresh(patch) : undefined
            if (moved) box = moved.box
            state.deadline += Date.now() - began
            if (changed && moved?.clean) return merged.reason === "new frame part" ? { [recheck]: patch } : recheck
            return { status: "rejected", ...merged, ...notices, ...version(), applied: moved?.applied,
              message: "Shared build refused the patch. Inspect the new checkout, fix it and try again." }
          }
          result = { ...result, integrated: merged.revision }
        }
      } finally {
        impact = undefined
        state.reviewing = false
        unavailable(false)
      }
    }
    // An unsuccessful search is a hint. Only a published result ends the job.
    if (origin && !result.integrated) return result
    const answer = finish(state, result, Date.now(), result.stack_only === true, out_of_ideas)
    if (state.best === result) {
      state.bestReason = reason
      journal.accept(id, result)
    }
    if (!result.integrated && state.clue && out_of_ideas && result.score_after !== 100) {
      state.stop = "clue"
      return { ...result, message: "Coding is over. The clue and any clean gain are saved." }
    }
    return answer
  })

  // A clean merge may absorb part of a patch. Check and review the actual
  // remaining diff on the new base before asking for admission again.
  const checkFinish = (reason: string, out_of_ideas = false, terminal = false, origin?: "search") => Effect.gen(function* () {
    let retry = true
    let reviewFrames = options.reviewFrames
    for (;;) {
      const answer = yield* checkOnce(reason, out_of_ideas, terminal, retry, origin, reviewFrames)
      if (answer === recheck) reviewFrames = undefined
      else if (typeof answer !== "string" && recheck in answer) reviewFrames = answer[recheck]
      else return answer
      retry = false
    }
  })

  const related = options.related
  const customTools = [
    tool("coding", "read", "Read lines from a file.", T.Object({
      path: text, start: T.Optional(T.Integer({ minimum: 1 })), lines: T.Optional(T.Integer({ minimum: 1 }))
    }), ({ path, start = 1, lines = 200 }) => box.exec(["sed", "-n", `${start},${start + lines - 1}p`, "--", path])),
    tool("coding", "edit", "Replace one unique string.", T.Object({ path: text, old: text, replacement: T.String() }),
      args => box.exec(["python3", "-c", edit], JSON.stringify(args))),
    tool("coding", "grep", "Search file contents by regex.", T.Object({ pattern: text, path: T.Optional(text) }),
      ({ pattern, path = "." }) => box.exec(["rg", "-n", "--", pattern, path])),
    tool("coding", "glob", "List files by glob.", T.Object({ pattern: text }),
      ({ pattern }) => box.exec(["rg", "--files", "-g", pattern])),
    // A shell script can compile hundreds of variants that no journal, viewer or later worker sees.
    // The low priority keeps the tools of the other workers fast.
    tool("coding", "bash", "Read files and search the game. Stops after 20 seconds. Do not compile here: test_variants saves each test, the shell does not.",
      T.Object({ command: text }), ({ command }) => box.exec(["bash", "-c", command], "", 20).pipe(
        Effect.catchIf(error => (error.cause as { code?: number } | undefined)?.code === 124, () =>
          Effect.succeed("Stopped after 20 seconds. Read less at once, or use test_variants to compile.")))),
    tool("coding", "diff", "Compare this function with its target.", T.Object({ rows: T.Optional(T.Integer({ minimum: 1 })) }),
      ({ rows = 24 }) => box.gc(["diff", ...target, "--rows", String(rows)])),
    tool("coding", "draft", "Decompile the original and your current file, and show the lines where they say something different.", T.Object({}),
      () => box.exec(["/opt/gc/draft", ...target])),
    tool("coding", "why", "Say which choice of the compiler makes the current code differ, and what kind of edit changes it.", T.Object({}),
      () => box.gc(["why", ...target])),
    ...related ? [tool("coding", "related",
      "Find direct callers, callees and matched examples sharing an inline in the pinned source. Use {} for this target or give both unit and symbol.",
      T.Object({ unit: T.Optional(T.String({ minLength: 1, maxLength: 512 })),
        symbol: T.Optional(T.String({ minLength: 1, maxLength: 1024 })) }, { additionalProperties: false }),
      ({ unit, symbol }) => {
        if (!!unit !== !!symbol) return Effect.succeed("Give both unit and symbol or neither.")
        return Effect.try(() => related(unit && symbol ? { unit, symbol } : job))
          .pipe(Effect.catch(() => Effect.succeed({ error: "Related evidence is unavailable for this function." })))
      })] : [],
    tool("coding", "test_variants", "Test one idea with literal text edits against the current tree. Each result.id is a test ID.", batch, tests),
    ...state.features?.accessor ? [tool("coding", "test_accessor",
      "Test an existing getter or setter across the game without editing files. Give member Class::field or a global, and accessor name without parentheses.",
      accessorArgs, testAccessor)] : [],
    tool("coding", "keep_variant", "Apply a tested patch.", T.Object({ test_id: text }), ({ test_id }) => {
      const edits = journal.edits(id, test_id)
      return edits ? box.gc(["keep", "--edits"], edits) : Effect.succeed("Use a compiled test ID from this job.")
    }),
    tool("coding", "finish", "Check a match or finish when out of ideas.", T.Object({
      reason: text, out_of_ideas: T.Optional(T.Boolean())
    }), ({ reason, out_of_ideas }) => checkFinish(reason, out_of_ideas)),
    tool("both", "library", "Search this run's evidence by record ID, symbol, file or text. If a phrase misses, all terms must occur in one record.",
      T.Object({ query: T.String({ minLength: 1, maxLength: 2048 }) }),
      ({ query }) => Effect.sync(() => journal.library(query))),
    tool("writing", "save_lesson", "Save a lesson with test IDs from this job.", lesson,
      data => Effect.sync(() => journal.save(id, "lesson", data))),
    tool("writing", "set_fact", "Write or clear a fact about the game.", fact,
      data => Effect.sync(() => journal.save(id, "fact", data))),
    tool("writing", "link_subjects", "Link a subject to a game entity.", link,
      data => Effect.sync(() => journal.save(id, "link", data))),
    tool("writing", "request_follow_up", "Flag an issue outside this job.", T.Object({ subject, why: text }),
      data => Effect.sync(() => journal.save(id, "follow_up", data)))
  ]
  // The worker retains its own tool list while finish waits for both readers.
  // The extra capabilities exist only during review of this candidate.
  const reviewTools: Tool[] = [
    ...inspectionTools(customTools).filter(t => t.name !== "diff"),
    tool("coding", "diff", "Compare the current checkout with the original. Give both unit and symbol for any function, or neither for the target. more counts omitted rows.",
      diffArgs, ({ unit, symbol, rows = 24 }) => {
        if (!unit && !symbol) return box.gc(["diff", ...target, "--rows", String(rows)])
        if (!unit || !symbol) return Effect.succeed("Give both unit and symbol.")
        return box.gc(["diff", "--function", symbol, "--unit", unit, "--rows", String(rows)])
      }),
    tool("coding", "impact", impactDescription, impactArgs, args => Effect.succeed(impact && impactPage(impact, args)))
  ].map(t => ({ ...t, execute: (args, signal) => impact && state.reviewing
    ? t.execute(args, signal) : Promise.resolve("No patch is under review.") }))
  // The CLI has stopped. Both reviewers must inspect the saved patch, not
  // an unsubmitted experiment left in the worker's last checkout.
  const checkGain = (saved: Sandbox) => {
    box = saved
    partial = "code_gain"
    return checkFinish(state.bestReason ?? "Best saved patch.", true, true)
  }
  return { customTools, reviewTools, checkFinish, checkGain }
}
