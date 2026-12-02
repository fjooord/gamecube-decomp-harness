import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { getHarnessState, transitionHarnessState } from "@server/core/harness-state/state.js";
import { immediateTransactionEffect, type StateStore } from "@server/core/orchestrator-state";
import { withholdUnverifiedMeasures } from "@server/core/harness-runtime/phases/running/board/snapshot.js";
import { gameSteeringGate } from "@server/core/tools/steering-gate.js";
import { steeringCompletionIndexEffect } from "../checkpoint/completion-index.js";
import { addSavePointEffect, type SavePointRecord, type SavePointTrigger } from "../state";
import { fromPromise, fromSync, reason, runPromise, runSync } from "@server/core/shared/run";
import { Data, Effect, Schema } from "effect"

// HarnessSavePointInput stays a TypeScript type: it uses the imported type SavePointTrigger.
export interface HarnessSavePointInput {
  gameId: string; commandId: string; triggerKind: SavePointTrigger; label: string | null;
  reportPath: string; reportChangesPath: string; baseRef: string;
}
/** Outside the replay identity: the game's current configuration, not part of the command. */
export const HarnessSavePointOptions = Schema.Struct({
  /** The game's `matching.steeringGate`; omitted, the game's current configuration (`off` when unresolvable). */
  steeringGate: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String)))
})
export type HarnessSavePointOptions = typeof HarnessSavePointOptions.Type
function hash(text: string | Buffer): string { return createHash("sha256").update(text).digest("hex"); }
function identity(input: Pick<HarnessSavePointInput, "gameId" | "commandId">): string { return `save-point-${hash(`${input.gameId}:${input.commandId}`)}`; }
/** A save-point capture was refused: no harness, a reused command, a moved checkout or a failed git step. */
export class HarnessSavePointError extends Data.TaggedError("HarnessSavePointError")<{ readonly message: string }> {}

const savePointError = (message: string) => new HarnessSavePointError({ message });

const git = (root: string, args: string[]) => Effect.gen(function* () {
  const [stdout, stderr, code] = yield* fromPromise(() => {
    const proc = Bun.spawn(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
    return Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  });
  if (code !== 0) return yield* savePointError(`save-point git ${args[0]} failed: ${stderr.trim()}`);
  return stdout.trimEnd();
});

export function recordHarnessSavePointFailure(store: StateStore, input: { gameId: string; commandId: string; message: string }): boolean {
  return runSync(recordHarnessSavePointFailureEffect(store, input));
}

export const recordHarnessSavePointFailureEffect = (store: StateStore, input: { gameId: string; commandId: string; message: string }) =>
  immediateTransactionEffect(store.db, fromSync(() => {
    const state = getHarnessState(store.db, input.gameId);
    if (!state) return false;
    const eventId = `${identity(input)}:failure`;
    if (store.db.query("SELECT 1 FROM harness_timeline_entries WHERE game_id = ? AND event_id = ?").get(input.gameId, eventId)) return true;
    const blocker = { code: "save_point_capture_failed", source_kind: "save_point", source_id: input.commandId, message: input.message, recoverable: true };
    transitionHarnessState(store.db, {
      gameId: input.gameId, commandId: eventId, expectedRevision: state.identity.revision,
      patch: { readiness: { evidence: "blocked" }, execution: { blockers: [...state.execution.blockers.filter(item => !(item.code === blocker.code && item.source_id === blocker.source_id)), blocker] } },
      boundary: { eventId, kind: "failed", outcome: "save_point_capture_failed", recovery: { stage: "save_point_capture", command_id: input.commandId, message: input.message, retry: "same_command", prior_evidence_status: state.readiness.evidence, prior_blockers: state.execution.blockers } },
    });
    return true;
  }));

interface HarnessSavePointResult {
  savePoint: SavePointRecord;
  campaign: { id: string; gameId: string; branch: string | null; baseRef: string; createdAt: string };
  warning: string | null;
  freshness: "unknown" | "valid";
  blockerRaised: boolean;
}

/** The recorded request and result of an earlier capture of the same command (replayed, never re-run). */
interface ReplayEvidence { request: string; result: HarnessSavePointResult }

const replayEvidence = (payloadJson: string) =>
  fromSync((): ReplayEvidence => JSON.parse(payloadJson).evidence);

/** Capture existing evidence only. Never builds, stages, commits, or changes accepted source. */
export async function captureHarnessSavePoint(store: StateStore, input: HarnessSavePointInput, options: HarnessSavePointOptions = {}): Promise<HarnessSavePointResult> {
  return runPromise(captureHarnessSavePointEffect(store, input, options));
}

export const captureHarnessSavePointEffect = (store: StateStore, input: HarnessSavePointInput, options: HarnessSavePointOptions = {}) => Effect.gen(function* () {
  const state = yield* fromSync(() => getHarnessState(store.db, input.gameId));
  if (!state) return yield* savePointError(`No harness for ${input.gameId}`);
  if (!input.commandId.trim()) return yield* savePointError("Save-point command id is required");
  const id = identity(input);
  const request = JSON.stringify(input);
  const previous = yield* fromSync(() => store.db.query("SELECT payload_json FROM harness_timeline_entries WHERE game_id = ? AND event_id = ?").get(input.gameId, id) as { payload_json: string } | null);
  if (previous) {
    const evidence = yield* replayEvidence(previous.payload_json);
    if (evidence.request !== request) return yield* savePointError("Save-point command was reused with different input");
    return evidence.result;
  }
  const capture = Effect.gen(function* () {
    const repoRoot = state.source.worktree;
    const head = (yield* git(repoRoot, ["rev-parse", "HEAD"])).trim();
    if (!state.source.head || head !== state.source.head) return yield* savePointError("Save-point checkout HEAD differs from the accepted harness head");
    const branch = yield* git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const dirty = (yield* git(repoRoot, ["status", "--porcelain", "--untracked-files=all"])).length > 0;
    const sourceReport = resolve(repoRoot, input.reportPath);
    const sourceChanges = resolve(repoRoot, input.reportChangesPath);
    const reportBytes = yield* fromSync(() => existsSync(sourceReport) ? readFileSync(sourceReport) : null);
    const reportHash = reportBytes ? hash(reportBytes) : null;
    // A filename or mtime is not a build identity. Reuse only an immutable report
    // already anchored to this head and configuration by a validated boundary.
    const verified = yield* fromSync(() => {
      const anchors = store.db.query("SELECT payload_json FROM harness_timeline_entries WHERE game_id = ? AND kind = 'save_point' ORDER BY id DESC").all(input.gameId) as Array<{ payload_json: string }>;
      for (const row of anchors) {
        const boundary = JSON.parse(row.payload_json);
        if (boundary.source?.resulting_head !== head || boundary.source?.configuration !== state.source.configuration_revision || boundary.evidence?.freshness !== "valid") continue;
        const saveId = boundary.evidence.save_point_id;
        const prior = store.db.query("SELECT s.report_path FROM save_points s JOIN campaigns c ON c.id = s.campaign_id WHERE s.id = ? AND s.commit_sha = ? AND c.game_id = ?").get(saveId ?? "", head, input.gameId) as { report_path: string | null } | null;
        if (prior?.report_path && resolve(prior.report_path) !== sourceReport && existsSync(prior.report_path) && reportHash === hash(readFileSync(prior.report_path))) return true;
      }
      return false;
    });
    let measures: Record<string, unknown> = {};
    let matchedCodePercent: number | null = null;
    const reasons: string[] = [];
    if (dirty) reasons.push("worktree_dirty");
    if (!reportBytes) reasons.push("report_missing");
    if (!verified) reasons.push("report_not_verified_for_head_and_configuration");
    if (state.readiness.build !== "ready") reasons.push("build_not_ready");
    if (reasons.length === 0 && reportBytes) {
      const scored = yield* Effect.gen(function* () {
        const parsed = yield* fromSync((): unknown => JSON.parse(reportBytes.toString("utf8")));
        const report = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
        if (!report?.measures || typeof report.measures !== "object" || Array.isArray(report.measures)) return yield* savePointError("missing measures");
        // Active unverified matches and unresolved rollbacks receive no
        // completion credit at this checkout's HEAD. The archived report
        // stays byte-identical.
        const steeringGate = options.steeringGate !== undefined ? options.steeringGate : gameSteeringGate({ gameId: input.gameId });
        const completionIndex = yield* steeringCompletionIndexEffect(store, { gameId: input.gameId, steeringGate }, repoRoot);
        const withheld: Record<string, unknown> = yield* fromSync(() => ({ ...withholdUnverifiedMeasures(report, completionIndex) }));
        const score = withheld.matched_code_percent;
        if (typeof score !== "number" || !Number.isFinite(score)) return yield* savePointError("invalid score");
        return { measures: withheld, score };
      }).pipe(Effect.catchCause(() => Effect.succeed(null)));
      if (scored) {
        measures = scored.measures;
        matchedCodePercent = scored.score;
      } else {
        reasons.push("invalid_report");
        measures = {};
      }
    }
    const freshness = reasons.length ? "unknown" : "valid";
    const artifactDir = resolve(dirname(store.stateDir), "evidence", "save-points", id);
    yield* fromPromise(() => mkdir(artifactDir, { recursive: true }));
    const reportPath = reportBytes ? resolve(artifactDir, "report.json") : null;
    if (reportPath && reportBytes) yield* fromPromise(() => writeFile(reportPath, reportBytes));
    const reportChangesPath = (yield* fromSync(() => existsSync(sourceChanges))) ? resolve(artifactDir, "report_changes.json") : null;
    if (reportChangesPath) yield* fromPromise(() => writeFile(reportChangesPath, readFileSync(sourceChanges)));
    const finalHead = (yield* git(repoRoot, ["rev-parse", "HEAD"])).trim();
    if (finalHead !== head || ((yield* git(repoRoot, ["status", "--porcelain", "--untracked-files=all"])).length > 0) !== dirty) {
      return yield* savePointError("Worktree changed during save-point capture");
    }
    return yield* immediateTransactionEffect(store.db, Effect.gen(function* () {
      const concurrent = yield* fromSync(() => store.db.query("SELECT payload_json FROM harness_timeline_entries WHERE game_id = ? AND event_id = ?").get(input.gameId, id) as { payload_json: string } | null);
      if (concurrent) {
        const evidence = yield* replayEvidence(concurrent.payload_json);
        if (evidence.request !== request) return yield* savePointError("Save-point command was reused with different input");
        return evidence.result;
      }
      const current = yield* fromSync(() => getHarnessState(store.db, input.gameId));
      if (!current || current.identity.revision !== state.identity.revision) return yield* savePointError("Harness changed during save-point capture; retry the command");
      const campaign = yield* fromSync(() => {
        const existing = store.db.query("SELECT id, game_id AS gameId, branch, base_ref AS baseRef, created_at AS createdAt FROM campaigns WHERE game_id = ? ORDER BY created_at LIMIT 1").get(input.gameId) as { id: string; gameId: string; branch: string | null; baseRef: string; createdAt: string } | null;
        if (existing) return existing;
        const created = { id: `harness-campaign-${hash(input.gameId)}`, gameId: input.gameId, branch, baseRef: input.baseRef, createdAt: new Date().toISOString() };
        store.db.query("INSERT INTO campaigns(id,game_id,branch,base_ref,created_at) VALUES(?,?,?,?,?)").run(created.id, input.gameId, branch, input.baseRef, created.createdAt);
        return created;
      });
      const record = yield* addSavePointEffect(store, { id, campaignId: campaign.id, runId: state.history.run_id, triggerKind: input.triggerKind, label: input.label,
        commitSha: head, branch, baseRef: input.baseRef, baseSha: state.source.upstream_revision, worktreeDirty: dirty, committed: false,
        matchedCodePercent, reportPath, reportChangesPath, artifactDir, payload: { freshness, unknown_reasons: reasons, measures, report_sha256: reportHash, configuration_revision: state.source.configuration_revision } });
      const ownFailure = (item: { code: string; source_id: string }) => (item.code === "save_point_capture_failed" || item.code === "save_point_evidence_unknown") && item.source_id === input.commandId;
      const blockers = current.execution.blockers.filter(item => !ownFailure(item));
      if (freshness === "unknown") blockers.push({ code: "save_point_evidence_unknown", source_kind: "save_point", source_id: input.commandId, message: reasons.join(", "), recoverable: true });
      const failed = yield* fromSync(() => store.db.query("SELECT payload_json FROM harness_timeline_entries WHERE game_id = ? AND event_id = ?").get(input.gameId, `${id}:failure`) as { payload_json: string } | null);
      const recovery = failed ? yield* fromSync((): { prior_evidence_status?: unknown; prior_blockers?: unknown } | null | undefined => JSON.parse(failed.payload_json).recovery) : null;
      const recoverOwnEvidence = freshness === "valid" && current.readiness.evidence === "blocked" &&
        recovery?.prior_evidence_status === "ready" && JSON.stringify(blockers) === JSON.stringify(recovery.prior_blockers);
      const result: HarnessSavePointResult = { savePoint: record, campaign, warning: reasons.length ? reasons.join(", ") : null, freshness, blockerRaised: freshness === "unknown" };
      yield* fromSync(() => transitionHarnessState(store.db, { gameId: input.gameId, expectedRevision: current.identity.revision, commandId: id,
        patch: { history: { save_point_id: id }, ...(freshness === "unknown" ? { readiness: { evidence: "blocked" as const } } : recoverOwnEvidence ? { readiness: { evidence: "ready" as const } } : {}), execution: { blockers } },
        boundary: { eventId: id, kind: "save_point", outcome: freshness === "valid" ? "recorded" : "evidence_unknown", runId: state.history.run_id,
          evidence: { request, result, save_point_id: id, freshness, report_sha256: reportHash, unknown_reasons: reasons } },
      }));
      return result;
    }));
  });
  // Any capture failure is recorded on the harness, then surfaces unchanged (a failed record replaces it, as before).
  return yield* capture.pipe(Effect.catchCause((cause) => {
    const error = reason(cause);
    return recordHarnessSavePointFailureEffect(store, { gameId: input.gameId, commandId: input.commandId, message: error instanceof Error ? error.message : String(error) })
      .pipe(Effect.andThen(Effect.failCause(cause)));
  }));
});
