// `replay --fixture <dir> --engine live|replay|fake [--db <path>]` (plan §6.9,
// M13 step 1): runs the shadow handler's code path, adjudicateAdvisories, on a
// frozen fixture against a dedicated kernel database, and prints the
// adjudication. It needs no runtime state: the candidate is built from the
// fixture and nests under a seeded parent run.
// - `replay`: the kernel's offline fakes answer with the fixture's recorded
//   extraction and probabilities; nothing reaches the network.
// - `fake`: the deterministic note reader extracts, the fake classifier
//   answers its default p = 0.5 (so every decided advisory abstains).
// - `live`: the production node kernel (codex-lb extraction, Jev decisions).
// The fixture's digests are verified first. When the command ends, its parent
// run, session and container are marked terminal (done/ended, or error when
// the adjudication errored or the replay threw), then the trace doctor runs.
// Replaying into an existing `--db` reuses that database's prior results: the
// parent run has fixed ids per fixture and engine, and every node carries a
// requestId (`replay:<fixture>:<engine>:<parent run>:…`), so a repeated replay reopens the
// same parent and returns the recorded extraction and decisions without new
// engine requests (the kernel replays a requestId only for the same request,
// parent included).
import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import type { DoctorReport } from "@codecaine-ai/agent-kernel/doctor";
import { fakeOk } from "@codecaine-ai/agent-kernel/model-nodes/testing";
import {
  adjudicateAdvisoriesEffect,
  thresholdsFor,
  type AdvisoryAdjudication,
  type AdvisoryAdjudicationConfig,
  type LlmReviewCandidate,
} from "@server/core/agent-catalog/agents/running/worker/advisory-adjudication/index.js";
import { readAdvisoryAdjudicationConfigEffect } from "@server/core/agent-catalog/agents/running/worker/advisory-adjudication/config.js";
import { invariant } from "@server/core/shared/invariant";
import { fromPromise, fromSync, runPromise, runSync } from "@server/core/shared/run";
import { Data, Effect } from "effect";
import type { QaScanFinding } from "@server/core/validation/qa/scan-diff.js";
import type { AdvisoryFindingRef, CheckpointKnowledge } from "@server/generated/baml_client/types";

import { assertKnownFlagsEffect, engineFlagEffect, requiredFlagEffect, stringFlagEffect, type CalibrationArgs } from "./args.js";
import { fakeExtractCheckpointKnowledge } from "./fake-extractor.js";
import { REPLAY_FIXTURE_FILES, type FixtureProbabilityRow, type ReplayFixtureManifest } from "./freeze-replay.js";
import { openCalibrationKernelEffect, seededParentIds, tryFinally, type FakeEngineScript, type ParentIds, type ParentOutcome } from "./kernels.js";
import { canonicalJson, readJsonlEffect, sha256Hex } from "./store.js";
import type { CalibrationEngine } from "./types.js";

// ReplayFixture stays a TypeScript type: it uses the imported type ReplayFixtureManifest.
export interface ReplayFixture {
  dir: string;
  name: string;
  manifest: ReplayFixtureManifest;
  findings: QaScanFinding[];
  patchText: string;
  noteText: string;
  checkpoint: { id: string; attempt_index: number; exact_match: boolean; old_score: number | null; new_score: number | null };
  extraction: CheckpointKnowledge;
  probabilities: FixtureProbabilityRow[];
}

/** Reads a fixture and verifies every file against the manifest's sha256. */
/** A replay fixture is missing or altered, or the replay itself failed. */
export class ReplayError extends Data.TaggedError("ReplayError")<{ readonly message: string }> {}

const replayError = (message: string) => new ReplayError({ message });

export function loadReplayFixture(dir: string): ReplayFixture {
  return runSync(loadReplayFixtureEffect(dir));
}

export const loadReplayFixtureEffect = (dir: string) => Effect.gen(function* () {
  const root = resolve(dir);
  const manifestPath = join(root, "manifest.json");
  if (!existsSync(manifestPath)) return yield* replayError(`replay: ${manifestPath} not found`);
  const manifest = yield* fromSync(() => JSON.parse(readFileSync(manifestPath, "utf8")) as ReplayFixtureManifest);
  const text: Record<string, string> = {};
  for (const name of REPLAY_FIXTURE_FILES) {
    const path = join(root, name);
    if (!existsSync(path)) return yield* replayError(`replay: fixture file ${name} is missing`);
    const content = yield* fromSync(() => readFileSync(path, "utf8"));
    text[name] = content;
    if (sha256Hex(content) !== manifest.files[name]) return yield* replayError(`replay: ${name} does not match its manifest digest`);
  }
  // Every fixture file was read above, so each lookup below holds text.
  const file = (name: (typeof REPLAY_FIXTURE_FILES)[number]): string => text[name] ?? "";
  const parsed = yield* fromSync(() => {
    const { source: _source, ...extraction } = JSON.parse(file("fixture-extraction.json")) as CheckpointKnowledge & { source?: string };
    return {
      findings: JSON.parse(file("findings.json")) as QaScanFinding[],
      checkpoint: JSON.parse(file("checkpoint.json")) as ReplayFixture["checkpoint"],
      extraction,
    };
  });
  const fixture: ReplayFixture = {
    dir: root,
    name: basename(root),
    manifest,
    findings: parsed.findings,
    patchText: file("qa_diff.patch"),
    noteText: file("note.txt"),
    checkpoint: parsed.checkpoint,
    extraction: parsed.extraction,
    probabilities: yield* readJsonlEffect<FixtureProbabilityRow>(join(root, "fixture-probabilities.jsonl")),
  };
  return fixture;
});

function candidateOf(fixture: ReplayFixture, kernel: { run_id: string; container_id: string; pi_session_id: string }): LlmReviewCandidate {
  return {
    schema: "llm_review_candidate_v1",
    mode: "shadow",
    eligible: true,
    pre_qa: { status: "passed", reasons: [] },
    post_return_check: "not-run",
    advisories: fixture.findings.map((finding) => ({ fingerprint: null, finding })),
    kernel,
    attempt_index: fixture.checkpoint.attempt_index,
    agent_output_path: "note.txt",
    scan_path: "qa_diff.patch",
    code_facts: {
      exact: fixture.checkpoint.exact_match === true,
      old_score: fixture.checkpoint.old_score,
      new_score: fixture.checkpoint.new_score,
    },
  };
}

/** The replay parent's ids: fixed per fixture content and engine, so a replay into the same --db reopens it. */
export function replayParentIds(fixture: ReplayFixture, engine: CalibrationEngine): ParentIds {
  return seededParentIds(`replay-${fixture.name}-${engine}`, `${canonicalJson(fixture.manifest.files)}\n${engine}`);
}

function fakeScript(fixture: ReplayFixture, engine: "replay" | "fake"): FakeEngineScript {
  return {
    respond(request) {
      if (request.name !== "ExtractCheckpointKnowledge") {
        return { ok: false, failure: { kind: "other", message: `${request.name} is not part of the replay` } };
      }
      if (engine === "replay") return fakeOk(fixture.extraction);
      const [note, findings] = request.args as unknown as [string, AdvisoryFindingRef[]];
      return fakeOk(fakeExtractCheckpointKnowledge(note, findings));
    },
    probability(context) {
      if (engine === "fake") return 0.5;
      const state = context.state as { file?: unknown; line?: unknown };
      const row = fixture.probabilities.find((r) => r.file === state.file && r.line === state.line);
      return row?.probability ?? 0.5;
    },
  };
}

// ReplayResult stays a TypeScript type: it uses the imported type AdvisoryAdjudication.
export interface ReplayResult {
  adjudication: AdvisoryAdjudication;
  doctor: DoctorReport;
  dbPath: string;
  /** True when `--db` already held this fixture's replay for this engine: its nodes replayed prior results. */
  reusedDb: boolean;
}

export interface RunReplayOptions {
  fixtureDir: string;
  engine: CalibrationEngine;
  dbPath?: string;
  config?: AdvisoryAdjudicationConfig;
}

export function runReplay(opts: RunReplayOptions): Promise<ReplayResult> {
  return runPromise(runReplayEffect(opts));
}

export const runReplayEffect = (opts: RunReplayOptions) => Effect.gen(function* () {
  const fixture = yield* loadReplayFixtureEffect(opts.fixtureDir);
  const handle = yield* openCalibrationKernelEffect({
    engine: opts.engine === "live" ? "live" : "fake",
    label: "replay",
    parent: replayParentIds(fixture, opts.engine),
    ...(opts.dbPath !== undefined && { dbPath: opts.dbPath }),
    ...(opts.engine !== "live" && { fake: fakeScript(fixture, opts.engine) }),
  });
  // Any failure before the adjudication returns leaves the parent marked as failed.
  let outcome: ParentOutcome = "error";
  return yield* tryFinally(
    Effect.gen(function* () {
      const shipped = opts.config ?? (yield* readAdvisoryAdjudicationConfigEffect());
      let config = shipped;
      if (opts.engine !== "live") {
        // Passes count only when served by the configured model: here, the fake classifier stands in for it.
        const thresholds = thresholdsFor(shipped);
        if (!thresholds) return yield* replayError(`replay: the config has no thresholds for ${shipped.model}`);
        const classifier = handle.classifier;
        invariant(classifier, "a fake calibration kernel always has a classifier");
        const ref = classifier.ref;
        config = { ...shipped, model: ref, thresholds: { [ref]: thresholds } };
      }
      const adjudication = yield* adjudicateAdvisoriesEffect({
        kernel: handle.kernel,
        candidate: candidateOf(fixture, { run_id: handle.parentRunId, container_id: handle.containerId, pi_session_id: handle.parentSessionId }),
        noteText: fixture.noteText,
        patchText: fixture.patchText,
        // The parent id is fixed by the fixture's content and engine: same-named fixtures with other content never share ids.
        requestIdPrefix: `replay:${fixture.name}:${opts.engine}:${handle.parentRunId}`,
        config,
      });
      outcome = adjudication.verdict === "error" ? "error" : "done";
      const finished = outcome;
      yield* fromPromise(() => handle.finish(finished));
      const doctor = yield* fromPromise(() => handle.doctor());
      const result: ReplayResult = { adjudication, doctor, dbPath: handle.dbPath, reusedDb: handle.reusedParent };
      return result;
    }),
    Effect.suspend(() => fromPromise(() => handle.close(outcome))),
  );
});

export function replayCommand(args: CalibrationArgs, print: (line: string) => void = console.log): Promise<ReplayResult> {
  return runPromise(replayCommandEffect(args, print));
}

export const replayCommandEffect = (args: CalibrationArgs, print: (line: string) => void = console.log) => Effect.gen(function* () {
  yield* assertKnownFlagsEffect(args, ["--fixture", "--engine", "--db"]);
  const engine = yield* engineFlagEffect(args);
  const dbPath = yield* stringFlagEffect(args, "--db");
  const result = yield* runReplayEffect({ fixtureDir: yield* requiredFlagEffect(args, "--fixture"), engine, ...(dbPath !== undefined && { dbPath }) });
  const { adjudication, doctor } = result;
  yield* fromSync(() => print(JSON.stringify(adjudication, null, 2)));
  const results = adjudication.advisories.map((a) => `${a.file}:${a.line} ${a.result}${a.probability !== undefined ? ` p=${a.probability}` : ""}`);
  yield* fromSync(() => print(`replay: ${adjudication.advisories.length} advisories adjudicated, verdict ${adjudication.verdict} (${results.join("; ")})`));
  if (result.reusedDb) {
    yield* fromSync(() => print(`replay: --db ${result.dbPath} already held this replay: its parent was reopened and nodes with the same requestId reused its prior results (no new engine requests)`));
  }
  const kept = engine === "live" || dbPath !== undefined ? `; kernel DB ${result.dbPath}` : "";
  yield* fromSync(() => print(`replay: extraction ${adjudication.extraction.status}; doctor ${doctor.ok ? "ok" : `${doctor.violations.length} violations`}${kept}`));
  if (adjudication.verdict === "error") return yield* replayError(`replay: adjudication failed: ${adjudication.error ?? "unknown error"}`);
  if (!doctor.ok) return yield* replayError("replay: the trace doctor found violations");
  return result;
});
