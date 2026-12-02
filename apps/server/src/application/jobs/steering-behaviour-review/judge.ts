// The Jev seam. The review talks to a BehaviourJudge; the production judge
// asks the node kernel's `decide` (the same path the advisory adjudication and
// calibration use: Jev served through Pi), tests inject a fake. The judge only
// answers; it records nothing outside the kernel database it was given.
import { createHash } from "node:crypto";

import type { DecisionOutcome } from "@codecaine-ai/agent-kernel/model-nodes";

import { boundHunk } from "@server/core/agent-catalog/agents/running/worker/advisory-adjudication/state.js";
import type { WorkerNodeKernel } from "@server/infrastructure/kernel/nodes/node-kernel.js";

import type { BehaviourHunk } from "./dataset.js";
import { STEERING_BEHAVIOUR_QUESTION_ID, steeringBehaviourQuestions, type BehaviourThresholds, type SteeringBehaviourQuestions } from "./question.js";
import { fromPromise, runPromise } from "@server/core/shared/run";
import { Effect, Schema } from "effect"

// BehaviourState stays a TypeScript type: it mixes an index signature with named keys.
/** The decision state Jev sees: code only, each side bounded like an advisory hunk. */
export interface BehaviourState {
  [key: string]: string;
  file: string;
  function: string;
  removed: string;
  added: string;
}

export const BehaviourAnswer = Schema.Struct({
  /** The question that was asked (always STEERING_BEHAVIOUR_QUESTION_ID from the production judge). */
  questionId: Schema.mutableKey(Schema.String),
  /** p(the added code behaves differently); null when the decision has no probability. */
  probability: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  /** Why no probability (engine-error, refusal, ...). */
  abstainReason: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  /** The model that served the decision. */
  servedModel: Schema.mutableKey(Schema.String)
})
export type BehaviourAnswer = typeof BehaviourAnswer.Type

export interface BehaviourJudge {
  /** The requested decision model. */
  readonly model: string;
  judge(hunk: BehaviourHunk, state: BehaviourState): Promise<BehaviourAnswer>;
}

export function behaviourState(hunk: BehaviourHunk): BehaviourState {
  return {
    file: hunk.file,
    function: hunk.function,
    removed: boundHunk(hunk.removed) ?? "",
    added: boundHunk(hunk.added) ?? "",
  };
}

export function behaviourDecisionName(hunkId: string): string {
  return `JudgeSteeringBehaviour:${hunkId}`;
}

/** Deterministic, so a rerun into the same kernel database replays instead of re-paying. */
export function behaviourRequestId(parts: { parentRunId: string; model: string; hunkId: string; state: BehaviourState; questions: SteeringBehaviourQuestions }): string {
  const digest = createHash("sha256")
    .update(JSON.stringify({ parent: parts.parentRunId, state: parts.state, questions: parts.questions }))
    .digest("hex")
    .slice(0, 24);
  return `steering-behaviour:${parts.model}:${parts.hunkId}:${digest}`;
}

/** A judge over a node kernel (live Jev, or the kernel's fake classifier). */
export function kernelBehaviourJudge(params: {
  kernel: Pick<WorkerNodeKernel, "decide">;
  parentRunId: string;
  model: string;
  thresholds: Pick<BehaviourThresholds, "passAt" | "failAt">;
}): BehaviourJudge {
  const questions = steeringBehaviourQuestions(params.thresholds);
  const judgeEffect = (hunk: BehaviourHunk, state: BehaviourState) => Effect.gen(function* () {
    const outcome: DecisionOutcome<SteeringBehaviourQuestions> = yield* fromPromise(() => params.kernel.decide(behaviourDecisionName(hunk.id), state, {
      questions,
      model: params.model,
      parentRunId: params.parentRunId,
      trigger: "judge",
      requestId: behaviourRequestId({ parentRunId: params.parentRunId, model: params.model, hunkId: hunk.id, state, questions }),
    }));
    const answer = outcome.answers[STEERING_BEHAVIOUR_QUESTION_ID];
    const probability = answer?.probability;
    const answered = typeof probability === "number" && answer?.abstainReason !== "engine-error" && answer?.abstainReason !== "refusal";
    return {
      questionId: STEERING_BEHAVIOUR_QUESTION_ID,
      probability: answered ? probability : null,
      ...(!answered && { abstainReason: answer?.abstainReason ?? outcome.abstainReason ?? outcome.error?.kind ?? "no-answer" }),
      servedModel: outcome.model,
    };
  });
  return {
    model: params.model,
    judge: (hunk, state) => runPromise(judgeEffect(hunk, state)),
  };
}
