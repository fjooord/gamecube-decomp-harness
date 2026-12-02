import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Console, Data, Effect } from "effect";
import { resolveGameEffect } from "../../apps/server/src/core/game-registry/resolver.ts";
import { gameConfigurationRevision } from "../../apps/server/src/core/game-registry/config-revision.ts";
import { immediateTransactionEffect, openStateEffect } from "../../apps/server/src/core/orchestrator-state/index.ts";
import { getHarnessStateEffect, transitionHarnessStateEffect } from "../../apps/server/src/core/harness-state/state.ts";
import { addSavePointEffect, ensureCampaignEffect } from "../../apps/server/src/core/harness-runtime/phases/pr/state/index.ts";
import { withholdUnverifiedMeasures } from "../../apps/server/src/core/harness-runtime/phases/running/board/snapshot.ts";
import { steeringCompletionIndexEffect } from "../../apps/server/src/core/harness-runtime/phases/pr/checkpoint/completion-index.ts";
import { sectionMeasuresFromReport } from "../../apps/server/src/core/validation/objdiff/section-measures.ts";
import { fromSync, runPromise } from "../../apps/server/src/core/shared/run.ts";

// Record an upstream Sync that an operator merged outside the harness and
// fast-forwarded into the game checkout. Mirrors publishHarnessEpochSync
// (harness head + upstream + pr_sync save point + run head in one transaction)
// without an epoch, and advances game_upstream_anchors like Sync publication.
// It never touches git, the snapshot, sandbox.json, or a run's lifecycle.

/** The runbook refused: a missing argument, or a checkout, report, harness or run it must not record. */
class RunbookError extends Data.TaggedError("RunbookError")<{ readonly message: string }> {}

const refuse = (message: string) => new RunbookError({ message });

const ROOT = "/Users/Ford/workspace/codebases/harnesses/gamecube-decomp-harness";
const argOf = (k: string) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined; };
const need = (k: string): Effect.Effect<string, RunbookError> => { const v = argOf(k); return v ? Effect.succeed(v) : Effect.fail(refuse(`missing ${k}`)); };
const GAME = argOf("--game") ?? "sms";
const dryRun = process.argv.includes("--dry-run");
const FULL = /^[0-9a-f]{40}$/;

function git(root: string, args: string[]): { code: number; out: string } {
  const p = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? -1, out: p.stdout.toString().trim() };
}

const main = Effect.gen(function* () {
  const NEW_HEAD = yield* need("--new");
  const PRIOR_HEAD = yield* need("--prior");
  const UPSTREAM = yield* need("--upstream");
  const PRIOR_UPSTREAM = yield* need("--prior-upstream");
  const REPORT = yield* need("--report");
  const EVIDENCE = yield* need("--evidence");
  const REASON = yield* need("--reason");
  const shas: ReadonlyArray<readonly [string, string]> = [["--new", NEW_HEAD], ["--prior", PRIOR_HEAD], ["--upstream", UPSTREAM], ["--prior-upstream", PRIOR_UPSTREAM]];
  for (const [k, v] of shas) {
    if (!FULL.test(v)) return yield* refuse(`${k} must be a full 40-char sha`);
  }

  const game = yield* resolveGameEffect({ gameId: GAME, orchestratorRoot: ROOT });
  const repo = game.repoRoot;
  const syncId = `operator-sync:upstream-${UPSTREAM}`;
  const savePointId = `operator-pr-sync-save-point-${UPSTREAM}`;
  const artifactDir = resolve(game.stateDir, "pr_sync_reports", `operator-sync-${UPSTREAM.slice(0, 12)}`);
  const archivedReport = resolve(artifactDir, "report.json");

  // Git preconditions: the checkout already sits at the published head.
  const head = (yield* fromSync(() => git(repo, ["rev-parse", "HEAD"]))).out;
  if (head !== NEW_HEAD) return yield* refuse(`checkout HEAD is ${head}, expected ${NEW_HEAD}`);
  if ((yield* fromSync(() => git(repo, ["status", "--porcelain", "--untracked-files=all"]))).out) return yield* refuse("checkout is dirty");
  const ancestry: ReadonlyArray<readonly [string, string]> = [[PRIOR_HEAD, NEW_HEAD], [UPSTREAM, NEW_HEAD], [PRIOR_UPSTREAM, UPSTREAM]];
  for (const [a, b] of ancestry) {
    if ((yield* fromSync(() => git(repo, ["merge-base", "--is-ancestor", a, b]))).code !== 0) return yield* refuse(`${a} is not an ancestor of ${b}`);
  }
  const branch = (yield* fromSync(() => git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]))).out;
  const upstreamRefHead = game.baseRef ? (yield* fromSync(() => git(repo, ["rev-parse", game.baseRef]))).out : null;

  const reportText = yield* fromSync(() => readFileSync(REPORT, "utf8"));
  const report = (yield* fromSync(() => JSON.parse(reportText))) as Record<string, unknown>;
  if (!report.measures || typeof report.measures !== "object") return yield* refuse(`${REPORT} has no measures`);

  const store = yield* openStateEffect(game.stateDir, { migrate: false });
  yield* Effect.gen(function* () {
    const state = yield* getHarnessStateEffect(store.db, GAME);
    if (!state) return yield* refuse(`no harness state for ${GAME}`);
    const replayed = (yield* fromSync(() => store.db.query("SELECT payload_json FROM harness_timeline_entries WHERE game_id = ? AND event_id = ?").get(GAME, syncId))) as { payload_json: string } | null;
    if (replayed) {
      const prior = (yield* fromSync(() => JSON.parse(replayed.payload_json))) as { source?: { resulting_head?: unknown; accepted_upstream?: unknown } } | null;
      if (prior?.source?.resulting_head !== NEW_HEAD || prior.source.accepted_upstream !== UPSTREAM) return yield* refuse(`conflicting replay of ${syncId}`);
      return yield* Console.log(`already recorded as ${syncId}; no change`);
    }
    const runId = state.history.run_id;
    if (!runId) return yield* refuse("harness has no run");
    const run = (yield* fromSync(() => store.db.query("SELECT game_id, head_revision, revision, status FROM runs WHERE id = ?").get(runId))) as { game_id: string; head_revision: string | null; revision: number; status: string } | null;
    yield* Console.log("before:", { revision: state.identity.revision, head: state.source.head, upstream: state.source.upstream_revision, readiness: state.readiness, execution: state.execution, history: state.history, run: run && { id: runId, status: run.status, head: run.head_revision, revision: run.revision } });
    if (state.source.head !== PRIOR_HEAD) return yield* refuse(`accepted head is ${state.source.head}, expected ${PRIOR_HEAD}`);
    if (state.source.upstream_revision !== PRIOR_UPSTREAM) return yield* refuse(`accepted upstream is ${state.source.upstream_revision}, expected ${PRIOR_UPSTREAM}`);
    if (state.execution.desired !== "paused" || state.execution.workflow !== "none" || state.execution.status !== "paused") return yield* refuse("harness must be paused with no workflow");
    if (state.execution.blockers.length) return yield* refuse("harness has blockers");
    if (!run || run.game_id !== GAME || run.head_revision !== PRIOR_HEAD) return yield* refuse(`run ${runId} head disagrees with ${PRIOR_HEAD}`);
    if (run.status === "active" || run.status === "running") return yield* refuse(`run ${runId} is ${run.status}`);
    const anchor = (yield* fromSync(() => store.db.query("SELECT upstream_revision FROM game_upstream_anchors WHERE game_id = ?").get(GAME))) as { upstream_revision: string } | null;
    const config = yield* fromSync(() => gameConfigurationRevision(game));
    yield* Console.log("upstream anchor:", anchor?.upstream_revision ?? null, "| baseRef", game.baseRef, "=", upstreamRefHead, "| config now", config.slice(0, 8), config === state.source.configuration_revision ? "(matches accepted)" : `(accepted ${state.source.configuration_revision.slice(0, 8)}; not changed here)`);

    // Measures as Sync publishes them: steering-gated games withhold unverified matches at this HEAD.
    const steeringGate = game.matching.steeringGate;
    const holds = yield* steeringCompletionIndexEffect(store, { gameId: GAME, ...(steeringGate !== undefined ? { steeringGate } : {}) }, repo);
    const measures: Record<string, unknown> = withholdUnverifiedMeasures(report, holds);
    const score = Number(measures.matched_code_percent);
    const dataScore = Number(measures.matched_data_percent);
    const sectionMeasures = yield* fromSync(() => sectionMeasuresFromReport(REPORT));
    yield* Console.log("measures (raw → published):", (report.measures as Record<string, unknown>).matched_code_percent, "→", measures.matched_code_percent, `| withheld holds: ${holds?.size ?? 0}`);
    if (!Number.isFinite(score)) return yield* refuse("invalid matched_code_percent");
    if (dryRun) return yield* Console.log("dry run: no change", { syncId, savePointId, archivedReport });

    yield* fromSync(() => {
      mkdirSync(artifactDir, { recursive: true });
      if (!existsSync(archivedReport)) copyFileSync(REPORT, archivedReport);
    });
    if ((yield* fromSync(() => readFileSync(archivedReport, "utf8"))) !== reportText) return yield* refuse(`${archivedReport} exists with different content`);

    const result = yield* immediateTransactionEffect(store.db, Effect.gen(function* () {
      const current = yield* getHarnessStateEffect(store.db, GAME);
      if (current?.identity.revision !== state.identity.revision) return yield* refuse("harness changed; retry");
      const campaign = yield* ensureCampaignEffect(store, { gameId: GAME, baseRef: game.baseRef });
      yield* addSavePointEffect(store, {
        id: savePointId, campaignId: campaign.id, runId, triggerKind: "pr_sync", label: "operator-upstream-sync-pr-sync",
        commitSha: NEW_HEAD, branch, baseRef: game.baseRef, baseSha: UPSTREAM, matchedCodePercent: score, reportPath: archivedReport, artifactDir,
        payload: { kind: "pr_sync", epoch_id: null, operator: true, measures, matched_data_percent: Number.isFinite(dataScore) ? dataScore : null,
          section_measures: sectionMeasures, prior_anchor: PRIOR_UPSTREAM, source_manifests: [], source_report: REPORT, evidence: EVIDENCE },
      });
      const next = yield* transitionHarnessStateEffect(store.db, {
        gameId: GAME, expectedRevision: current.identity.revision, commandId: syncId,
        patch: {
          source: { head: NEW_HEAD, upstream_revision: UPSTREAM },
          readiness: { build: "ready", evidence: "ready", sources: "ready" },
          execution: { workflow: "none", status: "paused", blockers: [] },
          history: { sync_id: syncId, save_point_id: savePointId },
        },
        boundary: {
          eventId: syncId, kind: "sync_completed", outcome: "source_changed", runId, epochId: null, syncId,
          evidence: { save_point_id: savePointId, report: archivedReport, freshness: "valid", measures, section_measures: sectionMeasures,
            source_manifests: [], operator: { reason: REASON, evidence: EVIDENCE, source_report: REPORT } },
        },
      });
      const changed = yield* fromSync(() => store.db.query("UPDATE runs SET head_revision = ?, revision = revision + 1 WHERE id = ? AND revision = ? AND head_revision = ?")
        .run(NEW_HEAD, runId, run.revision, PRIOR_HEAD));
      if (changed.changes !== 1) return yield* refuse(`run publication conflict for ${runId}`);
      const occurredAt = new Date().toISOString();
      yield* fromSync(() => store.db.query(`INSERT INTO game_upstream_anchors (game_id, upstream_revision, sync_id, caused_by_event_id, updated_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(game_id) DO UPDATE SET upstream_revision = excluded.upstream_revision,
        sync_id = excluded.sync_id, caused_by_event_id = excluded.caused_by_event_id, updated_at = excluded.updated_at`)
        .run(GAME, UPSTREAM, syncId, syncId, occurredAt));
      return next;
    }));
    const runAfter = yield* fromSync(() => store.db.query("SELECT head_revision, revision FROM runs WHERE id = ?").get(runId));
    yield* Console.log("after:", { revision: result.identity.revision, head: result.source.head, upstream: result.source.upstream_revision, readiness: result.readiness, execution: result.execution, history: result.history, run: runAfter });
  }).pipe(Effect.ensuring(Effect.sync(() => store.db.close())));
});

runPromise(main).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
