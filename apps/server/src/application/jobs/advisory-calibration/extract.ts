// `extract` (plan §6.9, bootstrap step 1): the real justification of every
// real item, read from its checkpoint's note by ExtractCheckpointKnowledge, one
// call per checkpoint. Items without a note get a null justification and no
// call. Each finished checkpoint is appended to extractions.jsonl at once and
// a failed call records nothing, so a rerun resumes where the last one stopped.
import { resolve } from "node:path";

import type { FakeCallRequest } from "@codecaine-ai/agent-kernel/model-nodes/testing";
import type { CheckpointKnowledge } from "@server/generated/baml_client/types";
import { NODE_CALL_MANIFESTS, NODE_CALL_MODEL } from "@server/infrastructure/kernel/nodes/functions.js";
import type { NodeCalls } from "@server/infrastructure/kernel/nodes/node-kernel.js";

import { findingRefOf } from "./advisory-case.js";
import { fromPromise, fromSync, runPromise } from "@server/core/shared/run";
import { Effect, Result } from "effect";
import { assertKnownFlagsEffect, engineFlagEffect, integerFlagEffect, stringFlagEffect, type CalibrationArgs } from "./args.js";
import { fakeExtractCheckpointKnowledge } from "./fake-extractor.js";
import { openCalibrationKernelEffect, seededParentIds, tryFinally, type CalibrationKernel } from "./kernels.js";
import { callRequestId, nodePromptHash } from "./request-ids.js";
import { appendJsonl, DEFAULT_CALIBRATION_DIR, loadDatasetEffect } from "./store.js";
import type { CalibrationItem, ExtractionRecord, NoteRecord } from "./types.js";
import { Schema } from "effect"

const EXTRACT_FUNCTION = "ExtractCheckpointKnowledge";
/** The kernel's default call reasoning, passed explicitly so the requestId digest names it. */
const EXTRACT_REASONING = "low";

export const ExtractSummary = Schema.Struct({
  /** Real items with an extraction after the run. */
  extracted: Schema.mutableKey(Schema.Number),
  /** Real items still without one. */
  missing: Schema.mutableKey(Schema.Number),
  /** Model calls made (0 for replay). */
  calls: Schema.mutableKey(Schema.Number),
  failed: Schema.mutableKey(Schema.Number),
  /** Extraction records appended. */
  written: Schema.mutableKey(Schema.Number)
})
export type ExtractSummary = typeof ExtractSummary.Type

// Checkpoint stays a TypeScript type: it uses the imported type NoteRecord.
interface Checkpoint {
  note: NoteRecord;
  items: CalibrationItem[];
}

function isCallError(error: unknown): error is Error & { runId: string; failure: { kind: string } } {
  return (
    error instanceof Error &&
    error.name === "KernelCallError" &&
    typeof (error as { failure?: { kind?: unknown } }).failure?.kind === "string"
  );
}

const fakeRespond = Effect.gen(function* () {
  const testing = yield* fromPromise(() => import("@codecaine-ai/agent-kernel/model-nodes/testing"));
  return (request: FakeCallRequest<NodeCalls>) => {
    if (request.name !== EXTRACT_FUNCTION) {
      return testing.fakeFailure({ kind: "other", message: `extract does not call ${request.name}` });
    }
    const [note, findings] = request.args as Parameters<typeof fakeExtractCheckpointKnowledge>;
    return testing.fakeOk(fakeExtractCheckpointKnowledge(note, findings));
  };
});

export function extractCommand(args: CalibrationArgs, print: (line: string) => void = console.log): Promise<ExtractSummary> {
  return runPromise(extractCommandEffect(args, print));
}

export const extractCommandEffect = (args: CalibrationArgs, print: (line: string) => void = console.log) => Effect.gen(function* () {
  yield* assertKnownFlagsEffect(args, ["--engine", "--dir", "--limit", "--db"]);
  const engine = yield* engineFlagEffect(args);
  const limit = yield* integerFlagEffect(args, "--limit");
  const dbPath = yield* stringFlagEffect(args, "--db");
  const dataset = yield* loadDatasetEffect((yield* stringFlagEffect(args, "--dir")) ?? DEFAULT_CALIBRATION_DIR);
  const real = dataset.items.filter((item) => !item.synthetic);
  const pending = real.filter((item) => !dataset.extractions.has(item.id));

  const withoutNote: CalibrationItem[] = [];
  const byNote = new Map<string, Checkpoint>();
  for (const item of pending) {
    const note = item.note_key === null ? undefined : dataset.notes.get(item.note_key);
    if (!note) {
      withoutNote.push(item);
      continue;
    }
    const checkpoint = byNote.get(note.key) ?? { note, items: [] };
    checkpoint.items.push(item);
    byNote.set(note.key, checkpoint);
  }
  const checkpoints = [...byNote.keys()].sort().flatMap((key) => byNote.get(key) ?? []);
  const planned = limit === undefined ? checkpoints : checkpoints.slice(0, limit);

  if (engine === "replay") {
    yield* fromSync(() => print(
      `extract (replay): ${real.length - pending.length}/${real.length} real items have extractions; ` +
        `${pending.length} lack one (${checkpoints.length} checkpoints with a note, ${withoutNote.length} items without a note); nothing written`,
    ));
    const summary: ExtractSummary = { extracted: real.length - pending.length, missing: pending.length, calls: 0, failed: 0, written: 0 };
    return summary;
  }

  let written = 0;
  const record = (row: ExtractionRecord) => fromSync(() => {
    appendJsonl(dataset.paths.extractions, row);
    written += 1;
  });
  for (const item of withoutNote) {
    yield* record({
      id: item.id,
      justification: null,
      evidence: [],
      kept: false,
      structured_field_used: false,
      source: "extract",
      extracted_at: new Date().toISOString(),
    });
  }

  let calls = 0;
  let failed = 0;
  if (planned.length > 0) {
    const respond = engine === "fake" ? yield* fakeRespond : undefined;
    const calibration: CalibrationKernel = yield* openCalibrationKernelEffect({
      engine,
      label: "extract",
      ...(dbPath !== undefined && { dbPath }),
      parent: seededParentIds("extract", `${resolve(dataset.paths.dir)}\n${engine}`),
      ...(respond !== undefined && { fake: { respond } }),
    });
    // The live kernel has no aliases, so the manifest's model is the one the call runs on.
    const model = engine === "live" ? NODE_CALL_MANIFESTS[EXTRACT_FUNCTION].model ?? NODE_CALL_MODEL : undefined;
    yield* tryFinally(Effect.gen(function* () {
      for (const [index, { note, items }] of planned.entries()) {
        const sorted = [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        let runId: string | undefined;
        calls += 1;
        const args: [string, ReturnType<typeof findingRefOf>[]] = [note.text, sorted.map(findingRefOf)];
        const called = yield* Effect.result(Effect.gen(function* () {
          const promptHash = yield* fromPromise(() => nodePromptHash());
          return yield* fromPromise((): Promise<CheckpointKnowledge> => calibration.kernel.call(EXTRACT_FUNCTION, args, {
            parentRunId: calibration.parentRunId,
            trigger: "post-run",
            reasoning: EXTRACT_REASONING,
            requestId: callRequestId("calibration-extract", note.key, {
              engine,
              parentRunId: calibration.parentRunId,
              name: EXTRACT_FUNCTION,
              args,
              reasoning: EXTRACT_REASONING,
              promptHash,
            }),
            onNodeStarted: (nodeIds) => {
              runId = nodeIds.runId;
            },
          }));
        }));
        if (Result.isFailure(called)) {
          // A failed model call records nothing and the run goes on; any other failure ends it.
          const error = called.failure.cause;
          if (!isCallError(error)) return yield* Effect.fail(called.failure);
          failed += 1;
          yield* fromSync(() => print(`[${index + 1}/${planned.length}] ${note.key}: ${error.message} (run ${error.runId}); not recorded`));
          continue;
        }
        const knowledge = called.success;
        const byFinding = new Map((knowledge.advisories ?? []).map((advisory) => [advisory.finding_id, advisory]));
        let justified = 0;
        for (const item of sorted) {
          const advisory = byFinding.get(item.id);
          const justification = typeof advisory?.justification === "string" && advisory.justification.trim() ? advisory.justification : null;
          if (justification !== null) justified += 1;
          yield* record({
            id: item.id,
            justification,
            evidence: Array.isArray(advisory?.evidence) ? advisory.evidence : [],
            kept: advisory?.kept === true,
            structured_field_used: knowledge.structured_field_used === true,
            source: "extract",
            ...(model !== undefined && { model }),
            ...(runId !== undefined && { run_id: runId }),
            extracted_at: new Date().toISOString(),
          });
        }
        yield* fromSync(() => print(`[${index + 1}/${planned.length}] ${note.key}: ${justified}/${sorted.length} findings justified`));
      }
    }), fromPromise(() => calibration.close()));
    if (engine === "live" && dbPath === undefined) yield* fromSync(() => print(`kernel database: ${calibration.dbPath}`));
  }

  const missing = pending.length - written;
  yield* fromSync(() => print(
    `extract (${engine}): ${calls} model calls (${failed} failed), ${written} extractions written` +
      ` (${withoutNote.length} without a note); ${real.length - missing}/${real.length} real items extracted, ${missing} remaining`,
  ));
  const summary: ExtractSummary = { extracted: real.length - missing, missing, calls, failed, written };
  return summary;
});
