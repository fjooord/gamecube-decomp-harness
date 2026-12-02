// `freeze-replay --source-root <dir> --run <id> --worker-state <id> --attempt <n> --out <dir>`
// (plan §6.9, round 2 A4-F6): freezes one historical attempt into a
// committed, sanitized fixture that `replay` runs with no runtime state:
//   manifest.json                 source ids, sha256 of every file (as written and of its source), the freeze command
//   findings.json                 the attempt's llm_review findings (summary.qaLint.findings)
//   qa_diff.patch                 the attempt patch (trimmed to the findings' hunks when over 64 KB)
//   note.txt                      the worker's final message
//   checkpoint.json               the checkpoint row subset adjudication needs
//   fixture-extraction.json       the extraction `--engine replay` answers (deterministic, from the note)
//   fixture-probabilities.jsonl   the probability `--engine replay` answers per warning (fixture values, not model output)
// Absolute paths become `<source-root>/…`, secret-looking environment values
// and token-like strings are replaced. History is read only (source-root.ts).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { isAdvisoryFinding } from "@server/core/validation/qa/advisory-fingerprint.js";
import type { QaScanFinding } from "@server/core/validation/qa/scan-diff.js";

import { fromSync, runPromise, runSync } from "@server/core/shared/run";
import { Data, Effect } from "effect";
import { assertKnownFlagsEffect, integerFlagEffect, numberFlagEffect, requiredFlagEffect, stringFlagEffect, type CalibrationArgs } from "./args.js";
import { fakeExtractCheckpointKnowledge } from "./fake-extractor.js";
import { assertNoShortSecretsEffect, createSanitizer, sanitizeDeep, sanitizeNoteText, type Sanitize } from "./sanitize.js";
import { assertOutputOutsideSourceEffect, openSourceRootEffect, type SourceRoot } from "./source-root.js";
import { sha256Hex } from "./store.js";
import { Schema } from "effect"

export const REPLAY_FIXTURE_FILES = [
  "findings.json",
  "qa_diff.patch",
  "note.txt",
  "checkpoint.json",
  "fixture-extraction.json",
  "fixture-probabilities.jsonl",
] as const;
export const MAX_FIXTURE_FILE_BYTES = 64 * 1024;
/** The probability `--engine replay` answers when `--probability` is not given. */
export const DEFAULT_FIXTURE_PROBABILITY = 0.9;

export const ReplayFixtureManifest = Schema.Struct({
  schema: Schema.mutableKey(Schema.Literal("advisory_replay_fixture_v1")),
  source: Schema.mutableKey(Schema.Struct({ game: Schema.mutableKey(Schema.String), run_id: Schema.mutableKey(Schema.String), worker_state_id: Schema.mutableKey(Schema.String), attempt: Schema.mutableKey(Schema.Number), checkpoint_id: Schema.mutableKey(Schema.String), target_key: Schema.mutableKey(Schema.NullOr(Schema.String)) })),
  /** sha256 of each fixture file as written. */
  files: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.String))),
  /** sha256 of each source as read, before sanitizing (paths sanitized). */
  sources: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Struct({ path: Schema.mutableKey(Schema.String), sha256: Schema.mutableKey(Schema.String) })))),
  trimmed: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  command: Schema.mutableKey(Schema.String),
  frozen_at: Schema.mutableKey(Schema.String),
  notes: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))
})
export type ReplayFixtureManifest = typeof ReplayFixtureManifest.Type

/** Advisory ids as adjudicateAdvisories assigns them: A1, A2, … in finding order. */
export function fixtureAdvisoryId(index: number): string {
  return `A${index + 1}`;
}

export const FixtureProbabilityRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  rule_id: Schema.mutableKey(Schema.String),
  file: Schema.mutableKey(Schema.String),
  line: Schema.mutableKey(Schema.Number),
  probability: Schema.mutableKey(Schema.Number),
  served_model: Schema.mutableKey(Schema.Null),
  source: Schema.mutableKey(Schema.Literal("fixture"))
})
export type FixtureProbabilityRow = typeof FixtureProbabilityRow.Type

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Keeps each file's headers and only the hunks whose new-file range holds a finding line. */
export function trimPatchToFindings(patch: string, findings: readonly QaScanFinding[]): string {
  const wanted = new Map<string, number[]>();
  for (const f of findings) wanted.set(f.file, [...(wanted.get(f.file) ?? []), f.line]);
  const out: string[] = [];
  let header: string[] = [];
  let headerEmitted = false;
  let fileLines: number[] | undefined;
  let hunk: string[] = [];
  let keep = false;
  let oldLeft = 0;
  let newLeft = 0;
  const flush = () => {
    if (hunk.length > 0 && keep) {
      if (!headerEmitted) out.push(...header);
      headerEmitted = true;
      out.push(...hunk);
    }
    hunk = [];
    keep = false;
  };
  for (const line of patch.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      // Inside a hunk body: counts, not prefixes, decide where it ends ("--- x" may be a removed line).
      hunk.push(line);
      if (line.startsWith("+")) newLeft -= 1;
      else if (line.startsWith("-")) oldLeft -= 1;
      else if (!line.startsWith("\\")) {
        oldLeft -= 1;
        newLeft -= 1;
      }
      continue;
    }
    if (line.startsWith("\\") && hunk.length > 0) {
      hunk.push(line);
      continue;
    }
    const match = HUNK_HEADER.exec(line);
    if (match) {
      flush();
      oldLeft = match[1] === undefined ? 1 : Number(match[1]);
      const start = Number(match[2]);
      newLeft = match[3] === undefined ? 1 : Number(match[3]);
      hunk = [line];
      keep = fileLines?.some((n) => n >= start && n < start + newLeft) ?? false;
      continue;
    }
    flush();
    if (line.startsWith("diff --git") || (line.startsWith("--- ") && header.some((h) => h.startsWith("+++ ")))) {
      header = [line];
      headerEmitted = false;
      fileLines = undefined;
      continue;
    }
    if (line.startsWith("+++ ")) {
      let path = line.slice(4).trim();
      if (path.startsWith("b/")) path = path.slice(2);
      fileLines = wanted.get(path);
    }
    if (line !== "") header.push(line);
  }
  flush();
  return `${out.join("\n")}\n`;
}

function cap(text: string, max = MAX_FIXTURE_FILE_BYTES): string {
  return Buffer.byteLength(text) <= max ? text : `${text.slice(0, max - 64)}\n… [trimmed to ${max} bytes]\n`;
}

/** Raw patches record absolute paths into the attempt's scan copies; reduce them to repo-relative paths. */
function normalizeRawPatchPaths(patch: string): string {
  return patch.replace(/^(---|\+\+\+) ([ab])\/.*?\/(?:pre_worker_source|attempt-\d+\.qa_current)\/(.*?)\t?$/gm, "$1 $2/$3");
}

const CheckpointRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  run_id: Schema.mutableKey(Schema.String),
  worker_state_id: Schema.mutableKey(Schema.String),
  attempt_index: Schema.mutableKey(Schema.Number),
  old_score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  new_score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  delta: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  exact_match: Schema.mutableKey(Schema.Number),
  qa_status: Schema.mutableKey(Schema.NullOr(Schema.String)),
  validation_status: Schema.mutableKey(Schema.String),
  artifact_path: Schema.mutableKey(Schema.NullOr(Schema.String)),
  metadata_json: Schema.mutableKey(Schema.String)
})
type CheckpointRow = typeof CheckpointRow.Type

// FreezeReplayOptions stays a TypeScript type: it uses the imported type SourceRoot.
export interface FreezeReplayOptions {
  source: SourceRoot;
  runId: string;
  workerStateId: string;
  attempt: number;
  outDir: string;
  probability?: number;
  sanitize?: Sanitize;
  /** Recorded in the manifest (already sanitized by the caller or not: it is sanitized here). */
  command?: string;
}

/** The replay fixture cannot be frozen: history is missing a piece, or an argument is invalid. */
export class FreezeReplayError extends Data.TaggedError("FreezeReplayError")<{ readonly message: string }> {}

const freezeError = (message: string) => new FreezeReplayError({ message });

export function freezeReplay(opts: FreezeReplayOptions): ReplayFixtureManifest {
  return runSync(freezeReplayEffect(opts));
}

export const freezeReplayEffect = (opts: FreezeReplayOptions) => Effect.gen(function* () {
  const { source, runId, workerStateId, attempt } = opts;
  yield* assertOutputOutsideSourceEffect(
    [opts.outDir, ...REPLAY_FIXTURE_FILES.map((name) => join(opts.outDir, name)), join(opts.outDir, "manifest.json")],
    source,
    "freeze-replay",
  );
  const sanitize = opts.sanitize ?? (yield* fromSync(() => createSanitizer({ sourceRoot: source.root })));
  const runDir = join(source.runsDir, runId);
  const workerDir = join(runDir, "worker_state", workerStateId);
  if (!existsSync(runDir)) return yield* freezeError(`freeze-replay: run ${runId} not found under ${source.runsDir}`);
  if (!existsSync(workerDir)) return yield* freezeError(`freeze-replay: worker state ${workerStateId} not found in run ${runId}`);
  const validationDir = join(workerDir, "runner_validation");
  const summaryPath = join(validationDir, `attempt-${attempt}.runner_validation.summary.json`);
  const summaryText = yield* fromSync(() => source.readText(summaryPath));
  if (summaryText === null) return yield* freezeError(`freeze-replay: no runner validation summary for attempt ${attempt}`);
  const summary = yield* fromSync(() => JSON.parse(summaryText) as { qaLint?: { findings?: QaScanFinding[] } });
  const findings = (summary.qaLint?.findings ?? []).filter(isAdvisoryFinding);
  if (findings.length === 0) return yield* freezeError(`freeze-replay: attempt ${attempt} has no llm_review findings`);

  let patchPath = join(validationDir, `attempt-${attempt}.qa_diff.patch`);
  let patchText = yield* fromSync(() => source.readText(patchPath));
  let rawPatch = false;
  if (patchText === null) {
    patchPath = join(validationDir, `attempt-${attempt}.qa_diff.raw.patch`);
    patchText = yield* fromSync(() => source.readText(patchPath));
    rawPatch = true;
  }
  if (patchText === null) return yield* freezeError(`freeze-replay: attempt ${attempt} has no qa_diff patch`);
  const patch = patchText;

  const store = yield* fromSync(() => source.openOrchestratorDb());
  const { row, targetKey } = yield* fromSync(() => {
    const found = store.db
      .query(
        `SELECT id, run_id, worker_state_id, attempt_index, old_score, new_score, delta, exact_match, qa_status,
                validation_status, artifact_path, metadata_json
           FROM worker_checkpoints WHERE worker_state_id = ? AND attempt_index = ?`,
      )
      .get(workerStateId, attempt) as CheckpointRow | null;
    const state = store.db.query("SELECT target_key FROM worker_state WHERE id = ?").get(workerStateId) as { target_key: string } | null;
    return { row: found, targetKey: state?.target_key ?? null };
  }).pipe(Effect.ensuring(Effect.sync(() => store.close())));
  if (!row) return yield* freezeError(`freeze-replay: no checkpoint row for worker state ${workerStateId} attempt ${attempt}`);
  if (row.run_id !== runId) return yield* freezeError(`freeze-replay: checkpoint ${row.id} belongs to run ${row.run_id}, not ${runId}`);
  const metadata = yield* fromSync(() => JSON.parse(row.metadata_json) as Record<string, unknown>);

  const outputPath = typeof metadata.agent_output_path === "string" ? source.rebase(metadata.agent_output_path) : null;
  const outputText = outputPath ? yield* fromSync(() => source.readText(outputPath)) : null;
  const noteSource = outputText !== null ? "agent_output" : "agent_note";
  const noteRaw = outputText ?? (metadata.agent_note !== undefined && metadata.agent_note !== null ? JSON.stringify(metadata.agent_note, null, 2) : null);
  if (noteRaw === null) return yield* freezeError(`freeze-replay: checkpoint ${row.id} has neither an agent output file nor an agent note`);

  // Every scrub runs before the refusal check, and every write after it, in their order.
  const prepared = yield* fromSync(() => {
    const trimmed: string[] = [];
    let patchOut = sanitize(rawPatch ? normalizeRawPatchPaths(patch) : patch);
    if (Buffer.byteLength(patchOut) > MAX_FIXTURE_FILE_BYTES) {
      patchOut = cap(trimPatchToFindings(patchOut, findings));
      trimmed.push("qa_diff.patch");
    }
    let noteOut = sanitizeNoteText(noteRaw, sanitize);
    if (Buffer.byteLength(noteOut) > MAX_FIXTURE_FILE_BYTES) {
      noteOut = cap(noteOut);
      trimmed.push("note.txt");
    }
    // Values are scrubbed before serialization, so a token pattern never eats JSON punctuation.
    const findingsOut = sanitizeDeep(findings, sanitize);
    const checkpointOut = sanitizeDeep(
      {
        id: row.id,
        run_id: row.run_id,
        worker_state_id: row.worker_state_id,
        attempt_index: row.attempt_index,
        target_key: targetKey,
        old_score: row.old_score,
        new_score: row.new_score,
        delta: row.delta,
        exact_match: row.exact_match === 1,
        qa_status: row.qa_status,
        validation_status: row.validation_status,
        agent_note: metadata.agent_note ?? null,
        metadata_keys: Object.keys(metadata).sort(),
      },
      sanitize,
    );
    const refs = findingsOut.map((f, index) => ({
      id: fixtureAdvisoryId(index),
      rule_id: f.rule_id,
      severity: f.severity as "warning" | "info",
      file: f.file,
      line: f.line,
      excerpt: f.excerpt,
      message: f.message,
    }));
    const extraction = { source: "fixture", ...fakeExtractCheckpointKnowledge(noteOut, refs) };
    const probability = opts.probability ?? DEFAULT_FIXTURE_PROBABILITY;
    const probabilities: FixtureProbabilityRow[] = refs
      .filter((ref) => ref.severity === "warning")
      .map((ref) => ({ id: ref.id, rule_id: ref.rule_id, file: ref.file, line: ref.line, probability, served_model: null, source: "fixture" }));

    const contents: Record<(typeof REPLAY_FIXTURE_FILES)[number], string> = {
      "findings.json": `${JSON.stringify(findingsOut, null, 2)}\n`,
      "qa_diff.patch": patchOut,
      "note.txt": noteOut.endsWith("\n") ? noteOut : `${noteOut}\n`,
      "checkpoint.json": `${JSON.stringify(checkpointOut, null, 2)}\n`,
      "fixture-extraction.json": `${JSON.stringify(extraction, null, 2)}\n`,
      "fixture-probabilities.jsonl": probabilities.map((r) => `${JSON.stringify(r)}\n`).join(""),
    };
    const shown = (path: string) => sanitize(path);
    const command = sanitize(
      opts.command ??
        `advisory-calibration freeze-replay --source-root ${source.root} --game ${source.game} --run ${runId} --worker-state ${workerStateId} --attempt ${attempt} --out ${opts.outDir}`,
    );
    // Every manifest field from history is scrubbed here, before the refusal check below.
    const sourcePaths = {
      summary: shown(summaryPath),
      patch: shown(patchPath),
      note: shown(outputPath ?? `${row.id}:metadata.agent_note`),
      checkpoint: shown(`${source.orchestratorDbPath}#worker_checkpoints/${row.id}`),
    };
    const manifestSource = sanitizeDeep(
      { game: source.game, run_id: runId, worker_state_id: workerStateId, attempt, checkpoint_id: row.id, target_key: targetKey },
      sanitize,
    );
    return { trimmed, contents, command, sourcePaths, manifestSource };
  });
  const { trimmed, contents, command, sourcePaths, manifestSource } = prepared;
  // Nothing is written when a short secret-looking value occurred anywhere above.
  yield* assertNoShortSecretsEffect(sanitize, "freeze-replay");
  return yield* fromSync((): ReplayFixtureManifest => {
    mkdirSync(opts.outDir, { recursive: true });
    const files: Record<string, string> = {};
    for (const name of REPLAY_FIXTURE_FILES) {
      writeFileSync(join(opts.outDir, name), contents[name]);
      files[name] = sha256Hex(contents[name]);
    }
    const manifest: ReplayFixtureManifest = {
      schema: "advisory_replay_fixture_v1",
      source: manifestSource,
      files,
      sources: {
        summary: { path: sourcePaths.summary, sha256: sha256Hex(summaryText) },
        patch: { path: sourcePaths.patch, sha256: sha256Hex(patch) },
        note: { path: sourcePaths.note, sha256: sha256Hex(noteRaw) },
        checkpoint: { path: sourcePaths.checkpoint, sha256: sha256Hex(row.metadata_json) },
      },
      trimmed,
      command,
      frozen_at: new Date().toISOString(),
      notes: [
        `note.txt is the worker's final message (${noteSource === "agent_output" ? "agent_output_path" : "metadata.agent_note"}).`,
        "fixture-extraction.json and fixture-probabilities.jsonl are deterministic fixture values for --engine replay, not model output.",
      ],
    };
    writeFileSync(join(opts.outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  });
});

export function freezeReplayCommand(args: CalibrationArgs, print: (line: string) => void = console.log): Promise<ReplayFixtureManifest> {
  return runPromise(freezeReplayCommandEffect(args, print));
}

export const freezeReplayCommandEffect = (args: CalibrationArgs, print: (line: string) => void = console.log) => Effect.gen(function* () {
  yield* assertKnownFlagsEffect(args, ["--source-root", "--game", "--run", "--worker-state", "--attempt", "--out", "--probability"]);
  const attempt = yield* integerFlagEffect(args, "--attempt");
  if (attempt === undefined) return yield* freezeError("advisory-calibration freeze-replay: --attempt is required");
  const probability = yield* numberFlagEffect(args, "--probability");
  if (probability !== undefined && (probability < 0 || probability > 1)) return yield* freezeError("advisory-calibration freeze-replay: --probability must be in [0, 1]");
  const source = yield* openSourceRootEffect(yield* requiredFlagEffect(args, "--source-root"), (yield* stringFlagEffect(args, "--game")) ?? "melee");
  const outDir = resolve(yield* requiredFlagEffect(args, "--out"));
  const runId = yield* requiredFlagEffect(args, "--run");
  const workerStateId = yield* requiredFlagEffect(args, "--worker-state");
  const manifest = yield* freezeReplayEffect({
    source,
    runId,
    workerStateId,
    attempt,
    outDir,
    ...(probability !== undefined && { probability }),
    command: `advisory-calibration freeze-replay --source-root ${source.root} --game ${source.game} --run ${runId} --worker-state ${workerStateId} --attempt ${attempt} --out ${yield* requiredFlagEffect(args, "--out")}`,
  });
  yield* fromSync(() => print(`freeze-replay: ${Object.keys(manifest.files).length} files → ${outDir}${manifest.trimmed.length ? ` (trimmed: ${manifest.trimmed.join(", ")})` : ""}`));
  return manifest;
});
