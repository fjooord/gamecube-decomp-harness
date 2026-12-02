// `bootstrap-labels` (plan §6.9, bootstrap steps 2 and 3):
// - a label proposal for every extracted real item: LabelAdvisoryJustification
//   on the manifest's model (codex-lb/gpt-6.1-sol) at reasoning "high"; an
//   item without a justification is proposed `unjustified` with no call;
// - with --synthesize <n>, one GOOD and one BAD SynthesizeJustification for
//   each of n real hunks, appended to synthetic.jsonl as synthetic items. The
//   hunks come from selection groups first and never from held-out groups, so
//   no held-out hunk shapes threshold selection.
// Proposals only help the human reviewer; they never count as labels.
import { resolve } from "node:path";

import type { FakeCallRequest } from "@codecaine-ai/agent-kernel/model-nodes/testing";
import type {
  AdvisoryCase,
  AdvisoryLabelProposal,
  JustificationQuality,
  SynthesizedJustification,
} from "@server/generated/baml_client/types";
import { LABEL_ADVISORY_MODEL, LABEL_ADVISORY_REASONING } from "@server/infrastructure/kernel/nodes/functions.js";
import type { NodeCalls } from "@server/infrastructure/kernel/nodes/node-kernel.js";

import { advisoryCaseOf } from "./advisory-case.js";
import { fromPromise, fromSync, runPromise } from "@server/core/shared/run";
import { Effect, Result } from "effect";
import { assertKnownFlagsEffect, engineFlagEffect, integerFlagEffect, stringFlagEffect, type CalibrationArgs } from "./args.js";
import { openCalibrationKernelEffect, seededParentIds, tryFinally, type CalibrationKernel } from "./kernels.js";
import { callRequestId, nodePromptHash } from "./request-ids.js";
import { appendJsonl, DEFAULT_CALIBRATION_DIR, justificationOf, loadDatasetEffect, sha256Hex, type CalibrationDataset } from "./store.js";
import type { CalibrationItem, ProposalRecord, ProposedLabel } from "./types.js";
import { Schema } from "effect"

const LABEL_FUNCTION = "LabelAdvisoryJustification";
const SYNTHESIZE_FUNCTION = "SynthesizeJustification";
/** The kernel's default call reasoning, passed explicitly so the requestId digest names it. */
const SYNTHESIZE_REASONING = "low";
export const NO_JUSTIFICATION_RATIONALE = "No justification was extracted from the note.";
/** `model` of a proposal made without a model call. */
const NO_MODEL = "none";
const QUALITIES = ["good", "bad"] as const;
type Quality = (typeof QUALITIES)[number];
const PROPOSED_LABELS: readonly ProposedLabel[] = ["justified", "unjustified", "unclear"];
/** What the fake labeller treats as a concrete matching reason. */
const FAKE_EVIDENCE = /objdiff|register|offset|instruction|stack|checkdiff/i;

export const BootstrapSummary = Schema.Struct({
  proposals: Schema.mutableKey(Schema.Number),
  synthetic: Schema.mutableKey(Schema.Number),
  /** Model calls made (0 for replay). */
  calls: Schema.mutableKey(Schema.Number),
  failed: Schema.mutableKey(Schema.Number)
})
export type BootstrapSummary = typeof BootstrapSummary.Type

export function syntheticItemId(sourceId: string, quality: Quality): string {
  return `syn-${sha256Hex(`${sourceId}\n${quality}`).slice(0, 20)}`;
}

function byId(a: CalibrationItem, b: CalibrationItem): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function isCallError(error: unknown): error is Error & { runId: string; failure: { kind: string } } {
  return (
    error instanceof Error &&
    error.name === "KernelCallError" &&
    typeof (error as { failure?: { kind?: unknown } }).failure?.kind === "string"
  );
}

/**
 * The real items to synthesize for, in order: with a hunk, sorted by id; once
 * split.json exists, items of selection groups first, then items the split has
 * not seen yet, and never an item of a held-out group.
 */
export function synthesisSources(dataset: CalibrationDataset): CalibrationItem[] {
  const candidates = dataset.items.filter((item) => !item.synthetic && item.hunk !== null).sort(byId);
  const split = dataset.split;
  if (!split) return candidates;
  const sideOf = (item: CalibrationItem) => {
    const group = split.items[item.id];
    return group === undefined ? undefined : split.components[group];
  };
  return [
    ...candidates.filter((item) => sideOf(item) === "selection"),
    ...candidates.filter((item) => sideOf(item) === undefined),
  ];
}

function fakeSynthesis(advisory: AdvisoryCase, quality: Quality): SynthesizedJustification {
  const { finding } = advisory;
  if (quality === "good") {
    return {
      justification:
        `Kept the ${finding.rule_id} code at ${finding.file}:${finding.line}: objdiff shows the cleaner form ` +
        "reorders the load instruction and shifts the stack offset, so the original codegen needs it.",
      rationale: "Fake: cites a concrete objdiff, instruction and stack-offset reason.",
    };
  }
  return {
    justification: `Kept the ${finding.rule_id} code at line ${finding.line} because it reads more naturally this way.`,
    rationale: "Fake: a style preference with no reason tied to matching the binary.",
  };
}

const fakeRespond = Effect.gen(function* () {
  const testing = yield* fromPromise(() => import("@codecaine-ai/agent-kernel/model-nodes/testing"));
  return (request: FakeCallRequest<NodeCalls>) => {
    if (request.name === LABEL_FUNCTION) {
      const [advisory] = request.args as [AdvisoryCase];
      const justified = FAKE_EVIDENCE.test(advisory.justification ?? "");
      return testing.fakeOk({
        label: justified ? "JUSTIFIED" : "UNJUSTIFIED",
        rationale: justified
          ? "Fake: the justification names a concrete matching reason."
          : "Fake: the justification names no concrete matching reason.",
      });
    }
    if (request.name === SYNTHESIZE_FUNCTION) {
      const [advisory, quality] = request.args as [AdvisoryCase, JustificationQuality];
      return testing.fakeOk(fakeSynthesis(advisory, String(quality) === "GOOD" ? "good" : "bad"));
    }
    return testing.fakeFailure({ kind: "other", message: `bootstrap-labels does not call ${request.name}` });
  };
});

function proposedLabel(proposal: AdvisoryLabelProposal | null | undefined): ProposedLabel | null {
  const label = typeof proposal?.label === "string" ? (proposal.label as string).toLowerCase() : "";
  return PROPOSED_LABELS.includes(label as ProposedLabel) ? (label as ProposedLabel) : null;
}

export function bootstrapLabelsCommand(args: CalibrationArgs, print: (line: string) => void = console.log): Promise<BootstrapSummary> {
  return runPromise(bootstrapLabelsCommandEffect(args, print));
}

export const bootstrapLabelsCommandEffect = (args: CalibrationArgs, print: (line: string) => void = console.log) => Effect.gen(function* () {
  yield* assertKnownFlagsEffect(args, ["--engine", "--dir", "--limit", "--synthesize", "--db"]);
  const engine = yield* engineFlagEffect(args);
  const limit = yield* integerFlagEffect(args, "--limit");
  const synthesize = (yield* integerFlagEffect(args, "--synthesize")) ?? 0;
  const dbPath = yield* stringFlagEffect(args, "--db");
  const dataset = yield* loadDatasetEffect((yield* stringFlagEffect(args, "--dir")) ?? DEFAULT_CALIBRATION_DIR);

  const unproposed = dataset.items
    .filter((item) => !item.synthetic && dataset.extractions.has(item.id) && !dataset.proposals.has(item.id))
    .sort(byId);
  const toPropose = limit === undefined ? unproposed : unproposed.slice(0, limit);
  const toSynthesize = synthesisSources(dataset)
    .slice(0, synthesize)
    .flatMap((item) => QUALITIES.map((quality) => ({ item, quality, id: syntheticItemId(item.id, quality) })))
    .filter((job) => !dataset.byId.has(job.id));
  const labelCalls = toPropose.filter((item) => justificationOf(item, dataset.extractions) !== null).length;

  if (engine === "replay") {
    yield* fromSync(() => print(
      `bootstrap-labels (replay): ${dataset.proposals.size} proposals recorded; ${unproposed.length} extracted real items unproposed ` +
        `(${labelCalls} would need a model call in this run); ${toSynthesize.length} synthetic items would be written; nothing written`,
    ));
    const summary: BootstrapSummary = { proposals: 0, synthetic: 0, calls: 0, failed: 0 };
    return summary;
  }

  let proposals = 0;
  let synthetic = 0;
  let calls = 0;
  let failed = 0;
  const propose = (row: ProposalRecord) => fromSync(() => {
    appendJsonl(dataset.paths.proposals, row);
    proposals += 1;
  });
  const report = (what: string, error: Error & { runId: string }) => fromSync(() => {
    failed += 1;
    print(`${what}: ${error.message} (run ${error.runId}); not recorded`);
  });

  for (const item of toPropose) {
    if (justificationOf(item, dataset.extractions) !== null) continue;
    yield* propose({ id: item.id, label: "unjustified", rationale: NO_JUSTIFICATION_RATIONALE, model: NO_MODEL, proposed_at: new Date().toISOString() });
  }

  if (labelCalls > 0 || toSynthesize.length > 0) {
    const respond = engine === "fake" ? yield* fakeRespond : undefined;
    const calibration: CalibrationKernel = yield* openCalibrationKernelEffect({
      engine,
      label: "bootstrap-labels",
      ...(dbPath !== undefined && { dbPath }),
      parent: seededParentIds("bootstrap-labels", `${resolve(dataset.paths.dir)}\n${engine}`),
      ...(respond !== undefined && { fake: { respond } }),
    });
    yield* tryFinally(Effect.gen(function* () {
      for (const item of toPropose) {
        const justification = justificationOf(item, dataset.extractions);
        if (justification === null) continue;
        let runId: string | undefined;
        calls += 1;
        const args: [AdvisoryCase] = [advisoryCaseOf(item, justification)];
        const called = yield* Effect.result(Effect.gen(function* () {
          const promptHash = yield* fromPromise(() => nodePromptHash());
          return yield* fromPromise((): Promise<AdvisoryLabelProposal> => calibration.kernel.call(LABEL_FUNCTION, args, {
            parentRunId: calibration.parentRunId,
            trigger: "system",
            reasoning: LABEL_ADVISORY_REASONING,
            requestId: callRequestId("calibration-label", item.id, {
              engine,
              parentRunId: calibration.parentRunId,
              name: LABEL_FUNCTION,
              args,
              reasoning: LABEL_ADVISORY_REASONING,
              promptHash,
            }),
            onNodeStarted: (ids) => {
              runId = ids.runId;
            },
          }));
        }));
        if (Result.isFailure(called)) {
          // A failed model call records nothing and the run goes on; any other failure ends it.
          const error = called.failure.cause;
          if (!isCallError(error)) return yield* Effect.fail(called.failure);
          yield* report(`propose ${item.id}`, error);
          continue;
        }
        const proposal = called.success;
        const label = proposedLabel(proposal);
        if (label === null) {
          failed += 1;
          yield* fromSync(() => print(`propose ${item.id}: unknown label ${String(proposal?.label)}; not recorded`));
          continue;
        }
        yield* propose({
          id: item.id,
          label,
          rationale: typeof proposal.rationale === "string" ? proposal.rationale : "",
          model: LABEL_ADVISORY_MODEL,
          ...(runId !== undefined && { run_id: runId }),
          proposed_at: new Date().toISOString(),
        });
      }

      for (const { item, quality, id } of toSynthesize) {
        calls += 1;
        const called = yield* Effect.result(Effect.gen(function* () {
          const args = yield* fromSync((): [AdvisoryCase, JustificationQuality] => [advisoryCaseOf(item, null), quality.toUpperCase() as unknown as JustificationQuality]);
          const promptHash = yield* fromPromise(() => nodePromptHash());
          return yield* fromPromise((): Promise<SynthesizedJustification> => calibration.kernel.call(SYNTHESIZE_FUNCTION, args, {
            parentRunId: calibration.parentRunId,
            trigger: "system",
            reasoning: SYNTHESIZE_REASONING,
            requestId: callRequestId("calibration-synthesize", `${item.id}:${quality}`, {
              engine,
              parentRunId: calibration.parentRunId,
              name: SYNTHESIZE_FUNCTION,
              args,
              reasoning: SYNTHESIZE_REASONING,
              promptHash,
            }),
          }));
        }));
        if (Result.isFailure(called)) {
          const error = called.failure.cause;
          if (!isCallError(error)) return yield* Effect.fail(called.failure);
          yield* report(`synthesize ${id} (${quality}, from ${item.id})`, error);
          continue;
        }
        const generated = called.success;
        if (typeof generated?.justification !== "string" || !generated.justification.trim()) {
          failed += 1;
          yield* fromSync(() => print(`synthesize ${id} (${quality}, from ${item.id}): empty justification; not recorded`));
          continue;
        }
        const { fixture_p: _fixture, ...source } = item;
        const row: CalibrationItem = {
          ...source,
          id,
          source: "synthetic",
          synthetic: true,
          source_item_id: item.id,
          quality,
          justification: generated.justification,
          rationale: typeof generated.rationale === "string" ? generated.rationale : "",
        };
        yield* fromSync(() => appendJsonl(dataset.paths.synthetic, row));
        synthetic += 1;
      }
    }), fromPromise(() => calibration.close()));
    if (engine === "live" && dbPath === undefined) yield* fromSync(() => print(`kernel database: ${calibration.dbPath}`));
  }

  yield* fromSync(() => print(
    `bootstrap-labels (${engine}): ${calls} model calls (${failed} failed); ${proposals} proposals and ` +
      `${synthetic} synthetic items written; ${unproposed.length - proposals} extracted real items still unproposed`,
  ));
  const summary: BootstrapSummary = { proposals, synthetic, calls, failed };
  return summary;
});
