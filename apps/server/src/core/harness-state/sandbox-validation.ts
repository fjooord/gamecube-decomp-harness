import { gameConfigurationRevision } from "../game-registry/config-revision.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { Data, Effect, Result } from "effect";
import { fromPromise, fromSync, type Rejected, reason, runPromise, runSync } from "@server/core/shared/run";
import { invariant } from "@server/core/shared/invariant";
import type { ResolvedGame } from "../game-registry/resolver.js";
import { captureSandboxProvenance } from "../game-registry/sandbox-provenance.js";
import { provisionSandboxWorkspace } from "../job-queue/provisioning.js";
import { DaytonaSandboxProvider, type SandboxProvider } from "../job-queue/sandbox.js";
import { emitSandboxDeletedEvent } from "../job-queue/sandbox-events.js";
import type { StateStore } from "../orchestrator-state/index.js";
import { forceReportRun, reportRunOptionsForGame } from "../validation/report/run.js";
import { runCommand } from "../../infrastructure/shell/index.js";
import { getHarnessState, getHarnessStateEffect, type HarnessState, type HarnessStateError, transitionHarnessState, transitionHarnessStateEffect } from "./state.js";
import { getDispatchState, initializeDispatchState, requestDispatch, releaseDispatch, requireLease, requireLeaseEffect, heartbeatDispatch, type DispatchStateError, type StaleLeaseError } from "./lease.js";
import { recordSyncRequested, transitionSync } from "../harness-runtime/phases/sync/state.js";
import { transact } from "./transact.js";

/** Sandbox validation failed: a bad report, a missing precondition, or a sandbox build that differs from the host. */
export class SandboxValidationError extends Data.TaggedError("SandboxValidationError")<{ readonly message: string }> {}

const invalid = (message: string) => new SandboxValidationError({ message });

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** Compare every scored function, retaining identity and size; ignore machine-specific paths and timestamps. */
export const sandboxReportProjectionEffect = (text: string): Effect.Effect<string, SandboxValidationError | Rejected> => Effect.gen(function* () {
  const report = yield* fromSync(() => JSON.parse(text));
  if (!Array.isArray(report?.units)) return yield* invalid("Sandbox validation report must contain units");
  const rows: Array<[string, string, string, number]> = [];
  const identities = new Set<string>();
  for (const unit of report.units) {
    if (typeof unit.name !== "string" || !Array.isArray(unit.functions)) continue;
    for (const fn of unit.functions) {
      if (typeof fn.name !== "string" || fn.fuzzy_match_percent === undefined) continue;
      const score = Number(fn.fuzzy_match_percent);
      if (!Number.isFinite(score) || score < 0 || score > 100) return yield* invalid("Invalid sandbox report score");
      const identity = JSON.stringify([unit.name, fn.name]);
      if (identities.has(identity)) return yield* invalid(`Duplicate sandbox report function ${identity}`);
      identities.add(identity);
      rows.push([unit.name, fn.name, String(fn.size ?? ""), score]);
    }
  }
  if (!rows.length) return yield* invalid("Sandbox validation report has no scored functions");
  return JSON.stringify(rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
});

export function sandboxReportProjection(text: string): string {
  return runSync(sandboxReportProjectionEffect(text));
}

/** The report settings of a resolved game, in the shape reportRunOptionsForGame reads. */
function reportGameConfig(game: ResolvedGame) {
  const { reportPath, reportChangesPath, qaTarget } = game.validation;
  return {
    kind: game.kind,
    validation: {
      ...(reportPath === undefined ? {} : { reportPath }),
      ...(reportChangesPath === undefined ? {} : { reportChangesPath }),
      ...(qaTarget === undefined ? {} : { qaTarget }),
    },
  };
}

/** The harness state of a game that the validation already found initialized; rows are never deleted. */
const currentHarness = (store: StateStore, gameId: string): Effect.Effect<HarnessState, HarnessStateError | Rejected> =>
  getHarnessStateEffect(store.db, gameId).pipe(Effect.map((state) => {
    invariant(state, `Harness is not initialized for ${gameId}`);
    return state;
  }));

type ValidationFailure = SandboxValidationError | HarnessStateError | DispatchStateError | StaleLeaseError | Rejected;

export const validateHarnessSandboxEffect = (input: {
  store: StateStore; game: ResolvedGame; profile?: string;
  provider?: SandboxProvider;
  buildHost?: typeof forceReportRun;
  /** Reload resolved configuration after asynchronous provisioning/build. */
  reloadGame?: () => ResolvedGame;
}): Effect.Effect<{ evidencePath: string; ready: boolean }, ValidationFailure> => Effect.gen(function* () {
  const { store, game } = input;
  const gameId = game.gameId;
  const operation = `sandbox-validation-${randomUUID()}`;
  const traceId = `trace-${operation}`;
  const profile = yield* fromSync(() => captureSandboxProvenance(game, input.profile));
  if (!profile.snapshot_name || !profile.snapshot_baked_rev) return yield* invalid("Sandbox validation requires a configured snapshot and baked revision");
  const initial = yield* getHarnessStateEffect(store.db, gameId);
  if (!initial?.source.head || initial.readiness.build !== "ready") return yield* invalid("Complete initial Sync with accepted build evidence before sandbox validation");
  const head = initial.source.head;
  const config = yield* fromSync(() => gameConfigurationRevision(game));
  if (initial.source.configuration_revision !== config) return yield* invalid("Configuration changed since accepted Sync; sync before sandbox validation");
  const reportPath = game.validation.reportPath;
  if (reportPath === undefined) return yield* invalid("Sandbox validation requires a configured report path");
  const reportRelative = relative(initial.source.worktree, resolve(initial.source.worktree, reportPath));
  if (!reportRelative || isAbsolute(reportRelative) || reportRelative.startsWith("..")) return yield* invalid("Sandbox report must be inside the game checkout");
  const evidencePath = resolve(game.stateDir, "sandbox-validation", operation, "evidence.json");
  const context = { gameId, actor: "operator" as const, correlationId: operation };
  // The reservation calls the dispatch and Sync facades, which throw (and roll back) on their own failures.
  const leaseId = yield* transact(store.db, () => {
    if (getDispatchState(store, gameId)?.active_workflow) return Result.fail(invalid("Pause and settle active work before sandbox validation"));
    if (initial.execution.workflow !== "none") return Result.fail(invalid("Sandbox validation requires an idle harness"));
    initializeDispatchState(store, { gameId, traceId });
    recordSyncRequested(store, { ...context, commandId: `${operation}:reserve`, syncId: operation, traceId, observationSourceIdentity: "sandbox-validation", intake: { upstream_from: head, upstream_to: head, merged_pr_ids: [], corpus_batch_ids: [], knowledge_only: true } });
    const lease = requestDispatch(store, { ...context, commandId: `${operation}:lease`, kind: "sync", workflowId: operation, reason: "Validate sandbox build parity" });
    // No workflow held the lease when this transaction began, so the request acquires it.
    invariant(!lease.queued, "Sandbox validation dispatch is busy");
    // A terminal reservation cannot be mistaken for a resumable source Sync.
    // The dispatch lease remains exclusive until validation and cleanup finish.
    transitionSync(store, operation, { ...context, commandId: `${operation}:reservation`, expectedRevision: 0, patch: { status: "cancelled" }, payload: { discarded_staging_workspace_id: null, untouched_harness_head: head, untouched_submodule_heads: [], reason: "Sandbox validation lease reservation; no source Sync" } });
    transitionHarnessState(store.db, { gameId, expectedRevision: initial.identity.revision, commandId: `${operation}:begin`, patch: { readiness: { sandbox: "pending" } } });
    return Result.succeed(lease.leaseId);
  });
  let sandboxId: string | undefined;
  const provider = input.provider ?? new DaytonaSandboxProvider();
  // A missed heartbeat is retried on the next tick; the lease check before acceptance fences a lost lease.
  const heartbeat = setInterval(() => { try { heartbeatDispatch(store, { gameId, leaseId }); } catch { /* retried next tick */ } }, 30_000);
  const evidence: Record<string, unknown> = { operation, game_id: gameId, head, configuration_revision: config, sandbox: profile, report_path: reportRelative, started_at: new Date().toISOString(), status: "pending" };
  const persist = fromPromise(async () => { await mkdir(resolve(evidencePath, ".."), { recursive: true }); await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`); });
  const verifyHost = Effect.gen(function* () {
    const actual = yield* fromPromise(() => runCommand(initial.source.worktree, ["git", "rev-parse", "HEAD"]));
    const dirty = yield* fromPromise(() => runCommand(initial.source.worktree, ["git", "status", "--porcelain", "--untracked-files=no"]));
    if (actual.exitCode || actual.stdout.trim() !== head || dirty.exitCode || dirty.stdout.trim()) return yield* invalid("Accepted checkout head changed or tracked files are dirty");
    const current = yield* currentHarness(store, gameId);
    yield* requireLeaseEffect(store, leaseId, gameId);
    const reloaded = input.reloadGame?.() ?? game;
    if (current.source.head !== head || current.source.configuration_revision !== config || (yield* fromSync(() => gameConfigurationRevision(reloaded))) !== config) return yield* invalid("Accepted head or configuration changed during sandbox validation");
  });
  const deleteSandbox = (id: string) => Effect.gen(function* () {
    yield* fromPromise(() => provider.delete(id, "settlement"));
    yield* fromSync(() => emitSandboxDeletedEvent(store, { gameId, sandboxId: id, correlationId: operation, causationId: operation, traceId, reason: "settlement" }));
  });
  const validate = Effect.gen(function* () {
    yield* persist;
    yield* verifyHost;
    const host = yield* fromPromise(() => (input.buildHost ?? forceReportRun)(initial.source.worktree, { ...reportRunOptionsForGame(reportGameConfig(game)), generateChanges: false }));
    const hostText = yield* fromPromise(() => readFile(host.reportPath, "utf8"));
    const projection = yield* sandboxReportProjectionEffect(hostText);
    evidence.host_report_sha256 = digest(hostText);
    yield* fromPromise(() => writeFile(resolve(evidencePath, "../host-report.json"), hostText));
    const provision = yield* fromPromise(() => provisionSandboxWorkspace({ provider, sourceRepoRoot: initial.source.worktree, baseRev: head, snapshotBakedRev: profile.snapshot_baked_rev, workspaceRoot: profile.workspace_root, snapshot: profile.snapshot_name, resources: { cpu: profile.resource_class.cpu, memoryGiB: profile.resource_class.memory_gib, diskGiB: profile.resource_class.disk_gib }, ttlSeconds: 3600, labels: { game_id: gameId, run_id: operation, claim_id: operation, job_id: operation, job_lease_id: leaseId, dispatch_lease_id: leaseId, worker_state_id: operation, trace_id: traceId }, reportArtifactSources: [], event: { store, context: { gameId, correlationId: operation, causationId: operation, traceId, jobId: operation, claimId: operation, workerStateId: operation } } }));
    const provisionedId = provision.sandboxId;
    sandboxId = provisionedId;
    evidence.sandbox_id = provisionedId;
    const sandbox = yield* fromPromise(() => provider.get(provisionedId));
    if (!sandbox) return yield* invalid("Provisioned sandbox disappeared");
    const actual = yield* fromPromise(() => sandbox.exec(["git", "rev-parse", "HEAD"], { cwd: profile.workspace_root, timeoutMs: 30_000 }));
    if (actual.exitCode || actual.stdout.trim() !== head) return yield* invalid("Sandbox checkout does not match accepted head");
    const build = yield* fromPromise(() => sandbox.exec(["bash", "-lc", 'if [ ! -f build.ninja ]; then python3 configure.py || exit; fi; rm -f -- "$1"; ninja -k 0 "$1"', "--", reportRelative], { cwd: profile.workspace_root, timeoutMs: 20 * 60_000 }));
    evidence.build = build;
    if (build.exitCode !== 0) return yield* invalid(`Sandbox report build failed (${build.exitCode})`);
    const remoteText = yield* fromPromise(() => sandbox.readFile(resolve(profile.workspace_root, reportRelative)));
    yield* fromPromise(() => writeFile(resolve(evidencePath, "../sandbox-report.json"), remoteText));
    evidence.sandbox_report_sha256 = digest(remoteText);
    if ((yield* sandboxReportProjectionEffect(remoteText)) !== projection) return yield* invalid("Sandbox report differs from accepted host build");
    // The comparison's own result, so a consumer (the live load-test gate) need not infer it from `status`.
    evidence.report_comparison = "projection_equal";
    evidence.report_projection_sha256 = digest(projection);
    yield* verifyHost;
    yield* deleteSandbox(provisionedId);
    sandboxId = undefined;
    evidence.status = "passed";
    evidence.completed_at = new Date().toISOString();
    yield* persist;
    // The lease check throws StaleLeaseError (rolling back) when another holder took the lease.
    const ready = yield* transact(store.db, () => {
      requireLease(store, leaseId, gameId);
      const current = getHarnessState(store.db, gameId);
      invariant(current, `Harness is not initialized for ${gameId}`);
      if (current.source.head !== head || current.source.configuration_revision !== config) return Result.fail(invalid("Accepted head or configuration changed during sandbox validation"));
      const blockers = current.execution.blockers.filter(blocker => !["harness_sandbox_pending", "harness_sandbox_blocked", "sandbox_validation_failed"].includes(blocker.code));
      const ready = current.readiness.sources === "ready" && current.readiness.build === "ready" && current.readiness.evidence === "ready" && blockers.length === 0;
      transitionHarnessState(store.db, { gameId, expectedRevision: current.identity.revision, commandId: `${operation}:accepted`, patch: { readiness: { sandbox: "ready" }, execution: {
        blockers,
        status: ready ? (current.execution.desired === "paused" ? "paused" : "idle") : current.execution.status,
      } }, boundary: { eventId: `${operation}:accepted`, kind: ready ? "initial_sync_accepted" : "sandbox_validated", outcome: "sandbox_validated", evidence: { path: evidencePath, profile: profile.profile, snapshot: profile.snapshot_name, sandbox: profile, configuration_revision: config } } });
      return Result.succeed(ready);
    });
    return { evidencePath, ready };
  });
  const markFailed = (error: unknown) => Effect.gen(function* () {
    evidence.status = "failed";
    evidence.error = error instanceof Error ? error.message : String(error);
    yield* persist;
    const current = yield* currentHarness(store, gameId);
    yield* transitionHarnessStateEffect(store.db, { gameId, expectedRevision: current.identity.revision, commandId: `${operation}:failed`, patch: { readiness: { sandbox: "blocked" } }, boundary: { eventId: `${operation}:failed`, kind: "failed", outcome: "sandbox_validation_failed", evidence: { path: evidencePath } } });
  });
  // On a failure the evidence and the blocked readiness are recorded, then the failure is raised again.
  const outcome = yield* Effect.exit(validate.pipe(Effect.catchCause((cause) => markFailed(reason(cause)).pipe(Effect.andThen(Effect.failCause(cause))))));
  // Cleanup runs whatever the outcome; a cleanup failure replaces the outcome, and the lease is released last.
  clearInterval(heartbeat);
  const leftover = sandboxId;
  const deleted = yield* Effect.exit(leftover === undefined ? Effect.void : deleteSandbox(leftover));
  yield* fromSync(() => releaseDispatch(store, { ...context, commandId: `${operation}:release-lease`, leaseId }));
  yield* deleted;
  return yield* outcome;
});

export function validateHarnessSandbox(input: {
  store: StateStore; game: ResolvedGame; profile?: string;
  provider?: SandboxProvider;
  buildHost?: typeof forceReportRun;
  /** Reload resolved configuration after asynchronous provisioning/build. */
  reloadGame?: () => ResolvedGame;
}): Promise<{ evidencePath: string; ready: boolean }> {
  return runPromise(validateHarnessSandboxEffect(input));
}
