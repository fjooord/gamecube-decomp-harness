// `bun run server:job -- steering-behaviour-review [flags]` (plan
// sms-real-codegen §4 "Jev"): asks Jev the behaviour question for every hunk
// of the behaviour dataset and scores the answers against the audit labels
// and, where present, the IR gate.
//
//   --dataset <file>   default objectives/sms-real-codegen/data/sms-behaviour-change.jsonl
//   --out <dir>        default analysis/steering-behaviour-review/<iso>-<engine>/
//   --engine live|fake default live; live makes model calls and needs MODEL_NODES_LIVE=1
//   --model <ref>      default the pinned decide model (NODE_DECIDE_MODEL)
//   --db <path>        kernel database; default <out>/kernel.db (live) or a removed temp dir (fake)
//   --limit <n>        first n hunks only
//   --fake-probability <p>  the fake classifier's answer (fake only; default 0.5)
//
// Shadow-only and offline: the job writes `results.jsonl`, `summary.json` and
// (live) its own kernel database under --out, and nothing else. It opens its
// own kernel database (never the harness's), and never reads or writes worker
// state, the run-state database, advisory outcomes or the advisory
// adjudication's model-keyed thresholds. The live worker is unaffected.
import { join, resolve } from "node:path";

import { NODE_DECIDE_MODEL } from "@server/infrastructure/kernel/nodes/node-kernel.js";

import { fromPromise, fromSync, runPromise, runSync } from "@server/core/shared/run";
import { Data, Effect } from "effect";
import { readBehaviourDatasetEffect } from "./dataset.js";
import { kernelBehaviourJudge } from "./judge.js";
import { behaviourThresholdsForEffect, STEERING_BEHAVIOUR_QUESTION_ID } from "./question.js";
import { reviewHunksEffect, summarize, writeReviewArtifacts } from "./review.js";

export const STEERING_BEHAVIOUR_REVIEW_JOB = "steering-behaviour-review";
export const DEFAULT_BEHAVIOUR_DATASET = "objectives/sms-real-codegen/data/sms-behaviour-change.jsonl";
/** Artifact root, relative to the harness repo root (same convention as `analysis/advisory-adjudication/`). */
export const DEFAULT_BEHAVIOUR_OUT_ROOT = "analysis/steering-behaviour-review";
/** The pinned Jev release the worker's decisions use (not the advisory threshold table's key). */
export const DEFAULT_BEHAVIOUR_MODEL = NODE_DECIDE_MODEL;

const ENGINES = ["live", "fake"] as const;
type Engine = (typeof ENGINES)[number];
const FLAGS = new Set(["--dataset", "--out", "--engine", "--model", "--db", "--limit", "--fake-probability"]);

// BehaviourReviewArgs stays a TypeScript type: it uses Engine, which stays a TypeScript type.
export interface BehaviourReviewArgs {
  dataset: string;
  out: string;
  engine: Engine;
  model: string;
  db?: string;
  limit?: number;
  fakeProbability: number;
}

/** A steering-behaviour-review argument is unknown, missing its value, or out of range. */
export class BehaviourReviewArgsError extends Data.TaggedError("BehaviourReviewArgsError")<{ readonly message: string }> {}

const argsError = (message: string) => new BehaviourReviewArgsError({ message });

export function parseBehaviourReviewArgs(argv: readonly string[], now: Date = new Date()): BehaviourReviewArgs {
  return runSync(parseBehaviourReviewArgsEffect(argv, now));
}

export const parseBehaviourReviewArgsEffect = (argv: readonly string[], now: Date = new Date()): Effect.Effect<BehaviourReviewArgs, BehaviourReviewArgsError> => Effect.gen(function* () {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const eq = arg.indexOf("=");
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    if (!FLAGS.has(name)) return yield* argsError(`${STEERING_BEHAVIOUR_REVIEW_JOB}: unknown argument ${arg}`);
    const value = eq > 0 ? arg.slice(eq + 1) : argv[(i += 1)];
    if (value === undefined || value === "" || (eq < 0 && value.startsWith("--"))) return yield* argsError(`${STEERING_BEHAVIOUR_REVIEW_JOB}: missing value for ${name}`);
    flags.set(name, value);
  }
  const engine = flags.get("--engine") ?? "live";
  if (!(ENGINES as readonly string[]).includes(engine)) return yield* argsError(`${STEERING_BEHAVIOUR_REVIEW_JOB}: --engine must be ${ENGINES.join(" or ")}`);
  const limitRaw = flags.get("--limit");
  const limit = limitRaw === undefined ? undefined : Number(limitRaw);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) return yield* argsError(`${STEERING_BEHAVIOUR_REVIEW_JOB}: --limit must be a non-negative integer`);
  const fakeProbability = Number(flags.get("--fake-probability") ?? "0.5");
  if (!Number.isFinite(fakeProbability) || fakeProbability < 0 || fakeProbability > 1) return yield* argsError(`${STEERING_BEHAVIOUR_REVIEW_JOB}: --fake-probability must be in [0, 1]`);
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const db = flags.get("--db");
  const parsed: BehaviourReviewArgs = {
    dataset: flags.get("--dataset") ?? DEFAULT_BEHAVIOUR_DATASET,
    out: flags.get("--out") ?? join(DEFAULT_BEHAVIOUR_OUT_ROOT, `${stamp}-${engine}`),
    engine: engine as Engine,
    model: flags.get("--model") ?? DEFAULT_BEHAVIOUR_MODEL,
    ...(db !== undefined && { db }),
    ...(limit !== undefined && { limit }),
    fakeProbability,
  };
  return parsed;
});

export function steeringBehaviourReview(argv: readonly string[], print: (line: string) => void = console.log): Promise<void> {
  return runPromise(steeringBehaviourReviewEffect(argv, print));
}

export const steeringBehaviourReviewEffect = (argv: readonly string[], print: (line: string) => void = console.log) => Effect.gen(function* () {
  const args = yield* parseBehaviourReviewArgsEffect(argv);
  const all = yield* readBehaviourDatasetEffect(args.dataset);
  const hunks = args.limit === undefined ? all : all.slice(0, args.limit);
  const thresholds = yield* behaviourThresholdsForEffect(STEERING_BEHAVIOUR_QUESTION_ID);
  const outDir = resolve(args.out);
  // The calibration kernels: live = the production node kernel (Jev through Pi) over a dedicated
  // database; fake = the kernel's offline fake classifier. Loaded here so parsing stays cheap.
  const { openCalibrationKernelEffect, tryFinally } = yield* fromPromise(() => import("../advisory-calibration/kernels.js"));
  const handle = yield* openCalibrationKernelEffect({
    engine: args.engine,
    label: "steering-behaviour",
    ...(args.db !== undefined ? { dbPath: args.db } : args.engine === "live" ? { dbPath: join(outDir, "kernel.db") } : {}),
    fake: { probability: () => args.fakeProbability },
  });
  let failed = true;
  yield* tryFinally(
    Effect.gen(function* () {
      const judge = kernelBehaviourJudge({ kernel: handle.kernel, parentRunId: handle.parentRunId, model: args.model, thresholds });
      const results = yield* reviewHunksEffect({
        hunks,
        judge,
        thresholds,
        onResult: (result, index, total) => print(`[${index + 1}/${total}] ${result.id}: ${result.label} -> ${result.predicted}${result.probability === null ? "" : ` (p=${result.probability.toFixed(3)})`}`),
      });
      const summary = summarize(results, { thresholds, model: args.model, dataset: resolve(args.dataset), engine: args.engine });
      const paths = yield* fromSync(() => writeReviewArtifacts(outDir, results, summary));
      const d = summary.vs_dataset;
      yield* fromSync(() => {
        print(`${STEERING_BEHAVIOUR_REVIEW_JOB}: ${results.length} hunks; predicted ${JSON.stringify(summary.predicted)}; accuracy ${d.accuracy ?? "n/a"}; steering precision ${d.steering.precision ?? "n/a"} recall ${d.steering.recall ?? "n/a"}`);
        print(`results: ${paths.results}`);
        print(`summary: ${paths.summary}`);
      });
      failed = false;
    }),
    Effect.suspend(() => fromPromise(() => handle.close(failed ? "error" : "done"))),
  );
});
