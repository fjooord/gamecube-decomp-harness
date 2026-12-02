import { executeBuildTaskEffect, remoteBuildsEnabledEffect } from "@server/core/validation/build/execution.js";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import {
  isHostToolPlatform,
  requiredStateToolArtifactError,
  resolveStateToolArtifact,
  resolveToolPlatformEffect,
  type ToolPlatform,
} from "@server/core/tools/platform.js";
import { installMwccCacheShim } from "@server/core/tools/mwcc-cache.js";
import type { RegressionReport } from "@server/core/validation/objdiff/report";
import type { DispatchLeaseRevalidator } from "@server/core/harness-runtime/dispatch-guard";
import type { GameEventTraceLinkage } from "@server/core/harness-state/kernel-links.js";
import {
  baseConfigureCommand,
  configureCommandWithWrapper,
} from "@server/core/game-registry/configure-command.js";
import { uiLog } from "@server/infrastructure/logging/ui-log";
import { Database } from "bun:sqlite";
import { createOrchestratorStateOrm } from "@server/core/orchestrator-state";
import { branchSteeringHoldsEffect, type SteeringPrHold } from "./checkpoint/steering-holds.js";
import { unverifiedMatchKey } from "@server/core/harness-runtime/run-state/unverified-matches.js";
import { canonicalUnit, targetKey, unitKeyedGet, withUnitKeys, type UnitKeyGame } from "@server/core/harness-runtime/run-state/unit-key.js";
import { steeringGateActive } from "@server/core/tools/steering-gate.js";
import type { StateStore } from "@server/core/orchestrator-state";
import {
  CERTIFIED_REPAIR_HOLD_REASON,
  setAsideReason,
  verificationJudgements,
  type VerificationJudgement,
} from "@server/core/harness-runtime/phases/running/epochs/certified-regression.js";
import { fromPromise, fromSync, reason, runPromise, runSync } from "@server/core/shared/run";
import { Config, Data, Effect, Exit, Schema } from "effect"

export const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
export type JsonObject = typeof JsonObject.Type

export const CliResult = Schema.Struct({
  exitCode: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  stdout: Schema.mutableKey(Schema.String),
  stderr: Schema.mutableKey(Schema.String)
})
export type CliResult = typeof CliResult.Type

export const CodeIssuesResult = Schema.Struct({
  status: Schema.mutableKey(Schema.Literals(["clean", "issues", "unavailable"])),
  output: Schema.mutableKey(Schema.String),
  files: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))
})
export type CodeIssuesResult = typeof CodeIssuesResult.Type

// PrWorktreeGameContext stays a TypeScript type: it uses the imported type ToolPlatform.
export interface PrWorktreeGameContext {
  handoffDir?: string;
  game: { baseRef?: string; kind?: string; gameId?: string; steeringGate?: string | null; matching?: { steeringGate?: string | null } } | null;
  repoRoot: string;
  stateDir: string;
  toolPlatform?: ToolPlatform;
}

const WorkflowStatus = Schema.Literals(["started", "completed", "failed", "skipped"])
type WorkflowStatus = typeof WorkflowStatus.Type

// WorkflowEventInput stays a TypeScript type: it uses the imported type GameEventTraceLinkage.
interface WorkflowEventInput extends GameEventTraceLinkage {
  kind: "baseline";
  operation: string;
  status?: WorkflowStatus;
  detail?: string | null;
  metadata?: Record<string, unknown>;
}

// PrProductionWorkflowLinkage stays a TypeScript type: it uses the imported type GameEventTraceLinkage.
export interface PrProductionWorkflowLinkage extends GameEventTraceLinkage {
  workflowId: string;
}

const RunGitOptions = Schema.Struct({
  check: Schema.mutableKey(Schema.optionalKey(Schema.Boolean)),
  failureHint: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
type RunGitOptions = typeof RunGitOptions.Type

export interface PrWorktreeServiceDeps<Context extends PrWorktreeGameContext> {
  branchExists: (repoRoot: string, branch: string) => boolean;
  codeIssuesChecker?: (worktreeDir: string) => Promise<CodeIssuesResult>;
  isLocalBranchPrRecord: (record: JsonObject) => boolean;
  localBranchDiffBase: (repoRoot: string, baseRef: string, branch: string) => string;
  outputTail: (textValue: string, maxLength?: number) => string;
  prBranchPathSlug: (branch: string) => string;
  prWorkspacePath: (stateDir: string, runId: string, branch: string) => string;
  readRegressionReport: (reportChangesPath: string, title: string, maxRows: number) => Promise<RegressionReport>;
  runCli: (command: string[], cwd?: string) => Promise<CliResult>;
  runGit: (repoRoot: string, args: string[], options?: RunGitOptions) => Promise<CliResult>;
  submitWorkflowEvent?: (paths: Context, input: WorkflowEventInput) => Promise<JsonObject | null>;
  updatePrRecord: (stateDir: string, branch: string, updater: (record: JsonObject) => JsonObject) => JsonObject | null;
}

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function numberValue(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function dedupeStrings(values: string[]): string[] {
  return [...new Set(values)];
}

/** A PR worktree step was refused or failed: missing linkage, a failed git or build step, or a slice that is not ready. */
export class PrWorktreeError extends Data.TaggedError("PrWorktreeError")<{ readonly message: string }> {}

const prError = (message: string) => new PrWorktreeError({ message });

/**
 * `try { body } finally { finalizer }`: the finalizer runs after the body
 * whatever its outcome; a finalizer failure replaces the body's outcome, as a
 * throw in `finally` did.
 */
const tryFinally = <A, E, B, E2>(body: Effect.Effect<A, E>, finalizer: Effect.Effect<B, E2>): Effect.Effect<A, E | E2> =>
  Effect.exit(body).pipe(
    Effect.flatMap((exit) => finalizer.pipe(Effect.andThen(Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause)))),
  );

const requiredProductionTraceLinkage = (
  input: PrProductionWorkflowLinkage | undefined,
) => Effect.gen(function* () {
  if (!input) {
    return yield* prError("Production baseline tracing requires durable PR dispatch linkage");
  }
  const workflowId = input.workflowId.trim();
  const correlationId = input.correlationId.trim();
  const gameEventId = input.gameEventId.trim();
  const causedByEventId = input.causedByEventId?.trim() ?? "";
  if (!workflowId || !correlationId || !gameEventId || !causedByEventId) {
    return yield* prError("Production baseline tracing requires complete durable PR dispatch linkage");
  }
  if (correlationId !== workflowId) {
    return yield* prError(
      `Production baseline trace correlation ${correlationId} does not match owning PR workflow ${workflowId}`,
    );
  }
  const linkage: GameEventTraceLinkage = { correlationId, gameEventId, causedByEventId };
  return linkage;
});

/** Preserve the legacy primary manifest exactly; append only novel support paths. */
function manifestFiles(files: string[], supportFiles?: string[]): string[] {
  if (!supportFiles?.length) return files;
  const seen = new Set(files);
  const manifest = [...files];
  for (const file of supportFiles) {
    if (seen.has(file)) continue;
    seen.add(file);
    manifest.push(file);
  }
  return manifest;
}

function readJsonObject(path: string): JsonObject {
  try {
    if (!path || !existsSync(path)) return {};
    return asObject(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return {};
  }
}

function linkMissingFiles(sourceDir: string, targetDir: string): number {
  let linked = 0;
  mkdirSync(targetDir, { recursive: true });
  for (const entry of readdirSync(sourceDir)) {
    const sourcePath = resolve(sourceDir, entry);
    const targetPath = resolve(targetDir, entry);
    if (statSync(sourcePath).isDirectory()) {
      linked += linkMissingFiles(sourcePath, targetPath);
    } else if (!existsSync(targetPath)) {
      symlinkSync(sourcePath, targetPath);
      linked += 1;
    }
  }
  return linked;
}

const pathCommandExists = (command: string) => Effect.gen(function* () {
  const path = yield* Config.String("PATH").pipe(Config.withDefault(""));
  for (const entry of path.split(":")) {
    if (!entry) continue;
    if (existsSync(resolve(entry, command))) return true;
  }
  return false;
});

const seedLocalWibo = (paths: PrWorktreeGameContext, worktreeDir: string, toolPlatform: ToolPlatform) => Effect.gen(function* () {
  const localWibo = resolve(worktreeDir, "build", "tools", "wibo");
  const crossPlatformTarget = !isHostToolPlatform(toolPlatform);
  if (!crossPlatformTarget && existsSync(localWibo)) {
    yield* fromSync(() => installMwccCacheShim(worktreeDir));
    return true;
  }
  const source = yield* fromSync(() => resolveStateToolArtifact({ stateDir: paths.stateDir, name: "wibo", platform: toolPlatform }));
  if (!source) {
    if (crossPlatformTarget) {
      return yield* prError(requiredStateToolArtifactError({ stateDir: paths.stateDir, name: "wibo", platform: toolPlatform }).message);
    }
    return false;
  }
  yield* fromSync(() => {
    if (crossPlatformTarget) rmSync(localWibo, { recursive: true, force: true });
    mkdirSync(dirname(localWibo), { recursive: true });
    copyFileSync(source, localWibo);
  });
  // Best effort; copied game tools are usually already executable.
  yield* Effect.ignore(fromSync(() => chmodSync(localWibo, 0o755)));
  yield* fromSync(() => installMwccCacheShim(worktreeDir));
  return true;
});

const preferredConfigureCommand = (paths: PrWorktreeGameContext, worktreeDir: string) => Effect.gen(function* () {
  const baseCommand = baseConfigureCommand(paths.game);
  if (yield* remoteBuildsEnabledEffect) return ["/bin/sh", "-c", configureCommandWithWrapper(baseCommand, "build/tools/wibo")];
  const toolPlatform = yield* resolveToolPlatformEffect(paths.toolPlatform ? { targetPlatform: paths.toolPlatform } : {});
  if (yield* seedLocalWibo(paths, worktreeDir, toolPlatform)) {
    return ["/bin/sh", "-c", configureCommandWithWrapper(baseCommand, "build/tools/wibo")];
  }
  if (isHostToolPlatform(toolPlatform) && (yield* pathCommandExists("wibo"))) {
    return ["/bin/sh", "-c", configureCommandWithWrapper(baseCommand, "wibo")];
  }
  // The base command may carry shell substitutions (Melee flag probe); run it through sh.
  return ["/bin/sh", "-c", baseCommand];
});

function sourcePathFromUnit(name: string): string {
  const unit = name.split("::")[0] ?? "";
  const parts = unit.split("/").filter(Boolean);
  if (parts.length < 2) return "";
  return `src/${parts.slice(1).join("/")}.c`;
}

function withoutExtension(file: string): string {
  const slash = file.lastIndexOf("/");
  const dot = file.lastIndexOf(".");
  return dot > slash ? file.slice(0, dot) : file;
}

/**
 * Shipped files that carry a held function: a patch ships whole files, so a
 * file holding any held function's edit (newly exact, improved, regressed or
 * unscored) would publish that uncertified code beside its verified matches.
 * A unit maps to the source paths its report rows name, else to the shipped
 * file at `src/<unit>` or `src/<unit without its root>` (any extension).
 */
/**
 * Broken matches and fuzzy regressions that are certification-lane repairs
 * (a certified result below the upstream score it replaced): upstream sees a
 * real regression, so PR readiness keeps them as blockers, named with
 * `CERTIFIED_REPAIR_HOLD_REASON` rather than as an unexplained regression.
 */
function certifiedRepairRows(report: RegressionReport, judgements: ReadonlyMap<string, VerificationJudgement>) {
  return [...report.brokenMatches, ...report.fuzzyRegressions].flatMap((entry) => {
    // Report (module-prefixed) units against canonical certification keys: `verificationJudgements` tags its map.
    const judgement = unitKeyedGet(judgements, unverifiedMatchKey(entry.unitName, entry.itemName));
    return judgement?.kind === "certified" && setAsideReason(entry, judgement)
      ? [{ entry, certifiedScore: judgement.score }]
      : [];
  });
}

function heldShippedFiles(holds: SteeringPrHold[], report: RegressionReport, files: string[], game?: UnitKeyGame): Map<string, string[]> {
  // Report units carry the module prefix, hold units may not: both are keyed canonically.
  const unitPaths = new Map<string, Set<string>>();
  for (const entry of [...report.newMatches, ...report.improvements ?? [], ...report.brokenMatches, ...report.fuzzyRegressions]) {
    if (!entry.sourcePath) continue;
    const unit = canonicalUnit(game, entry.unitName);
    unitPaths.set(unit, (unitPaths.get(unit) ?? new Set()).add(entry.sourcePath));
  }
  const shipped = new Set(files);
  const heldFiles = new Map<string, string[]>();
  for (const hold of holds) {
    const named = unitPaths.get(canonicalUnit(game, hold.unit));
    const stems = new Set([`src/${hold.unit}`, `src/${hold.unit.split("/").slice(1).join("/")}`]);
    const candidates = named ? [...named] : files.filter((file) => stems.has(withoutExtension(file)));
    for (const file of candidates) {
      if (!shipped.has(file)) continue;
      heldFiles.set(file, [...(heldFiles.get(file) ?? []), `steering hold ${hold.unit}::${hold.symbol}: ${hold.detail}`]);
    }
  }
  return heldFiles;
}

// Upstream CI's "Issues" job rejects PRs that introduce clang semantic issues
// (-Wself-assign, conflicting prototypes, ...) that the MWCC match build never
// sees. Run the exact same container locally so a slice fails here, before it
// is pushed, instead of failing on the PR. The image is amd64-only, so the
// platform is pinned (Docker on Apple Silicon runs it under Rosetta).
const CHECK_ISSUES_IMAGE = "ghcr.io/doldecomp/melee/check-issues:latest";
let dockerAvailable: boolean | null = null;

export function createPrWorktreeService<Context extends PrWorktreeGameContext>(deps: PrWorktreeServiceDeps<Context>) {
  const {
    branchExists,
    isLocalBranchPrRecord,
    localBranchDiffBase,
    outputTail,
    prBranchPathSlug,
    prWorkspacePath,
    readRegressionReport,
    runCli,
    runGit,
    submitWorkflowEvent,
    updatePrRecord,
  } = deps;

  const cli = (command: string[], cwd?: string) => fromPromise(() => runCli(command, cwd));
  const git = (repoRoot: string, args: string[], options?: RunGitOptions) => fromPromise(() => runGit(repoRoot, args, options));
  const revalidate = (revalidateLease?: DispatchLeaseRevalidator) => fromSync(() => revalidateLease?.());
  const log = (channel: Parameters<typeof uiLog>[0], message: string) => Effect.sync(() => uiLog(channel, message));

  /**
   * Match credit for a verification report, plus every shipped file that
   * carries a held function's edit. Without an active steering gate (Melee)
   * nothing is read and only the legacy credit fields exist.
   */
  const steeringReview = (paths: Context, report: RegressionReport, sourceRef: string, files: string[]) => Effect.gen(function* () {
    const game = paths.game;
    const steeringGate = game?.matching?.steeringGate ?? game?.steeringGate;
    if (!game || !steeringGateActive(steeringGate)) {
      return {
        credit: { newMatches: report.newMatches.length, matchedCodeBytesDelta: report.summary.matchedCodeBytesDelta, steering: undefined },
        heldFiles: new Map<string, string[]>(),
        certifiedRepairs: new Map<string, VerificationJudgement>(),
      };
    }
    const gameId = game.gameId;
    if (!gameId) return yield* prError("Steering-gated PR verification requires a gameId.");
    const path = resolve(paths.stateDir, "orchestrator.sqlite");
    // Verification must never create/migrate production state. Missing state
    // fails closed rather than silently treating every raw 100% as certified.
    const { holds, certifiedRepairs } = yield* Effect.acquireUseRelease(
      fromSync(() => new Database(path, { readonly: true })),
      (db) => Effect.gen(function* () {
        // Labels only (the rows stay blockers): landings proven to be in the shipped source ref.
        // The ancestry callbacks keep their Promise shape: the readers take Promise predicates.
        const certifiedRepairs = yield* fromPromise(() => verificationJudgements({
          store: { db } as unknown as StateStore,
          gameId,
          scope: "upstream",
          measuredRev: sourceRef || null,
          isAncestor: async (ancestor, descendant) => !ancestor.startsWith("-") && !descendant.startsWith("-")
            && (await runGit(paths.repoRoot, ["merge-base", "--is-ancestor", ancestor, descendant], { check: false })).exitCode === 0,
        }));
        const holds = yield* branchSteeringHoldsEffect(
          { db, orm: createOrchestratorStateOrm(db), path, stateDir: paths.stateDir },
          { gameId, steeringGate: steeringGate ?? null },
          sourceRef ? async (rev) => (await runGit(paths.repoRoot,
            ["merge-base", "--is-ancestor", rev, sourceRef], { check: false })).exitCode === 0 : undefined,
        );
        return { holds, certifiedRepairs };
      }),
      (db) => Effect.sync(() => db.close()),
    );
    // Canonical keys on both sides: holds may name the unit without the report's module prefix.
    const byTarget = withUnitKeys(new Map(holds.map((hold) => [targetKey(gameId, hold.unit, hold.symbol), hold])), gameId);
    const held = report.newMatches.flatMap((entry) => {
      const hold = unitKeyedGet(byTarget, unverifiedMatchKey(entry.unitName, entry.itemName));
      return hold ? [{ entry, hold }] : [];
    });
    return {
      credit: {
        newMatches: report.newMatches.length - held.length,
        // Exact completion counts the whole function's size; bytesDelta is only
        // fuzzy movement and would leave credit behind for a 90% -> 100% hold.
        matchedCodeBytesDelta: report.summary.matchedCodeBytesDelta - held.reduce((total, { entry }) => total + entry.size, 0),
        steering: {
          rawNewMatches: report.newMatches.length,
          unverifiedMatches: held.filter(({ hold }) => hold.reason === "unverified_match").length,
          heldMatches: held.length,
          steeringHolds: held.map(({ hold }) => hold),
          rawMatchedCodeBytesDelta: report.summary.matchedCodeBytesDelta,
        },
      },
      heldFiles: heldShippedFiles(holds, report, files, gameId),
      certifiedRepairs,
    };
  });

  const rebuildProductionBaselineWithTrace = (
    paths: Context,
    revalidateLease?: DispatchLeaseRevalidator,
    traceLinkage: GameEventTraceLinkage | null = null,
  ) => Effect.gen(function* () {
    const { repoRoot } = paths;
    const baseRef = paths.game?.baseRef ?? "origin/master";
    const baseSha = (yield* git(repoRoot, ["rev-parse", "--verify", baseRef], { failureHint: `Unable to resolve ${baseRef}` })).stdout.trim();
    const worktreeDir = resolve(tmpdir(), `melee-baseline-${baseSha}`);
    const worktreeBaseline = resolve(worktreeDir, "build/GALE01/baseline.json");
    const cached = existsSync(worktreeBaseline);
    if (submitWorkflowEvent) {
      yield* fromPromise(() => submitWorkflowEvent(paths, {
        kind: "baseline",
        operation: "rebuildProductionBaseline",
        status: "started",
        detail: `${baseRef} ${baseSha.slice(0, 10)}${cached ? " cached" : ""}`.trim(),
        metadata: { baseRef, baseSha, cached, worktreeDir },
        ...traceLinkage!,
      }));
    }
    if (!cached) {
      if (!existsSync(worktreeDir)) {
        yield* log("ui", `baseline worktree add ${worktreeDir} @ ${baseSha.slice(0, 10)}`);
        yield* revalidate(revalidateLease);
        yield* git(repoRoot, ["worktree", "add", "--detach", worktreeDir, baseSha], { failureHint: "Unable to add the baseline worktree" });
      }
      // Original game assets under orig/ are gitignored (only .gitkeep skeleton
      // dirs are tracked), so a fresh worktree cannot split the DOL. Symlink
      // every asset file the main checkout has that the worktree lacks.
      const origSource = resolve(repoRoot, "orig");
      if (existsSync(origSource)) {
        const linked = yield* fromSync(() => linkMissingFiles(origSource, resolve(worktreeDir, "orig")));
        if (linked > 0) yield* log("ui", `baseline worktree linked ${linked} orig/ game asset file(s) from the main checkout`);
      }
      if (!existsSync(resolve(worktreeDir, "build.ninja"))) {
        yield* log("ui", "baseline configure started");
        const configure = yield* cli(yield* preferredConfigureCommand(paths, worktreeDir), worktreeDir);
        if (configure.exitCode !== 0) {
          return yield* prError(`Baseline configure failed (${configure.exitCode}): ${outputTail(configure.stderr || configure.stdout, 4000)}`);
        }
      }
      yield* log("ui", `baseline build started: ninja baseline @ ${baseSha.slice(0, 10)} (first build for this base SHA does a full build)`);
      const build = yield* cli(["ninja", "baseline"], worktreeDir);
      if (build.exitCode !== 0) {
        return yield* prError(`Baseline build failed (${build.exitCode}): ${outputTail(build.stderr || build.stdout, 4000)}`);
      }
      yield* log("ui", "baseline build complete");
    } else {
      yield* log("ui", `baseline reused from cache for ${baseSha.slice(0, 10)}`);
    }
    const baselinePath = resolve(repoRoot, "build/GALE01/baseline.json");
    yield* fromSync(() => {
      mkdirSync(dirname(baselinePath), { recursive: true });
      copyFileSync(worktreeBaseline, baselinePath);
    });
    yield* log("ui", `production baseline installed at ${baselinePath}`);
    const status = { baseRef, baseSha, worktreeDir, cached, baselinePath, installedAt: new Date().toISOString() };
    const statusPath = resolve(paths.handoffDir ?? resolve(paths.stateDir, "pr_handoff"), "baseline_status.json");
    yield* fromSync(() => {
      mkdirSync(dirname(statusPath), { recursive: true });
      writeFileSync(statusPath, JSON.stringify(status, null, 2), "utf8");
    });
    if (submitWorkflowEvent) {
      yield* fromPromise(() => submitWorkflowEvent(paths, {
        kind: "baseline",
        operation: "rebuildProductionBaseline",
        status: "completed",
        detail: `${baseSha.slice(0, 10)} installed`,
        metadata: status,
        ...traceLinkage!,
      }));
    }
    const result: JsonObject = status;
    return result;
  });

  const rebuildProductionBaselineEffect = (
    paths: Context,
    revalidateLease?: DispatchLeaseRevalidator,
    productionLinkage?: PrProductionWorkflowLinkage,
  ) => Effect.gen(function* () {
    const traceLinkage = submitWorkflowEvent
      ? yield* requiredProductionTraceLinkage(productionLinkage)
      : null;
    return yield* rebuildProductionBaselineWithTrace(paths, revalidateLease, traceLinkage);
  });

  async function rebuildProductionBaseline(
    paths: Context,
    revalidateLease?: DispatchLeaseRevalidator,
    productionLinkage?: PrProductionWorkflowLinkage,
  ): Promise<JsonObject> {
    return runPromise(rebuildProductionBaselineEffect(paths, revalidateLease, productionLinkage));
  }

  const ensureOpenPrBaselineEffect = (
    paths: Context,
    revalidateLease?: DispatchLeaseRevalidator,
    productionLinkage?: PrProductionWorkflowLinkage,
  ) => Effect.gen(function* () {
    const baseRef = paths.game?.baseRef ?? "origin/master";
    const baseSha = (yield* git(paths.repoRoot, ["rev-parse", "--verify", baseRef], { failureHint: `Unable to resolve ${baseRef}` })).stdout.trim();
    const status = readJsonObject(resolve(paths.stateDir, "pr_handoff", "baseline_status.json"));
    const worktreeDir = stringValue(status.worktreeDir);
    const baselinePath = worktreeDir ? resolve(worktreeDir, "build/GALE01/baseline.json") : "";
    if (stringValue(status.baseSha) === baseSha && worktreeDir && existsSync(baselinePath)) return status;

    const reason =
      stringValue(status.baseSha) && stringValue(status.baseSha) !== baseSha
        ? `baseline cache is stale (${stringValue(status.baseSha).slice(0, 10)} != ${baseSha.slice(0, 10)})`
        : worktreeDir && !existsSync(baselinePath)
          ? `baseline cache is missing at ${worktreeDir}`
          : "baseline cache is missing";
    const traceLinkage = submitWorkflowEvent
      ? yield* requiredProductionTraceLinkage(productionLinkage)
      : null;
    yield* log("ui", `open draft: ${reason}; rebuilding production baseline`);
    return yield* rebuildProductionBaselineWithTrace(paths, revalidateLease, traceLinkage);
  });

  async function ensureOpenPrBaseline(
    paths: Context,
    revalidateLease?: DispatchLeaseRevalidator,
    productionLinkage?: PrProductionWorkflowLinkage,
  ): Promise<JsonObject> {
    return runPromise(ensureOpenPrBaselineEffect(paths, revalidateLease, productionLinkage));
  }

  const verifyShipSetEffect = (
    paths: Context,
    baseline: JsonObject,
    matchPathspecs: string[],
    options: { revalidateLease?: DispatchLeaseRevalidator; sourceRef?: string } = {},
  ) => Effect.gen(function* () {
    const { repoRoot, stateDir } = paths;
    const worktreeDir = stringValue(baseline.worktreeDir);
    const baseSha = stringValue(baseline.baseSha);
    const handoffDir = paths.handoffDir ?? resolve(stateDir, "pr_handoff");
    const statusPath = resolve(handoffDir, "ship_status.json");
    const writeStatus = (status: JsonObject) => fromSync((): JsonObject => {
      mkdirSync(dirname(statusPath), { recursive: true });
      writeFileSync(statusPath, JSON.stringify(status, null, 2), "utf8");
      return status;
    });
    if (!worktreeDir || !baseSha || !existsSync(worktreeDir)) {
      return yield* prError("Ship-set verification needs the baseline worktree; run the rebuild-production-baseline step first.");
    }
    if (matchPathspecs.length === 0) {
      return yield* writeStatus({ status: "nothing_to_ship", baseSha, files: 0, checkedAt: new Date().toISOString() });
    }

    const patchPath = resolve(handoffDir, "ship_set.patch");
    yield* fromSync(() => mkdirSync(dirname(patchPath), { recursive: true }));
    let pathspecs = [...matchPathspecs];
    const droppedFiles = new Map<string, string[]>();

    // Survivor loop: anything that regresses the baseline drops out of the ship
    // set and the remainder re-verifies, until the assembly is clean. Dropped
    // symbols are already readmitted as rework by the branch QA pass.
    for (let round = 1; round <= 4; round += 1) {
      if (pathspecs.length === 0) {
        return yield* writeStatus({ status: "nothing_to_ship", baseSha, files: 0, droppedFiles: Object.fromEntries(droppedFiles), checkedAt: new Date().toISOString() });
      }
      const sourceRef = stringValue(options.sourceRef);
      const diff = yield* cli(["git", "diff", "--binary", baseSha, ...(sourceRef ? [sourceRef] : []), "--", ...pathspecs], repoRoot);
      if (diff.exitCode !== 0) return yield* prError(`Ship-set diff failed (${diff.exitCode}): ${outputTail(diff.stderr, 2000)}`);
      yield* fromSync(() => writeFileSync(patchPath, diff.stdout, "utf8"));

      const shippedCount = pathspecs.length;
      const { report, issues } = yield* tryFinally(
        Effect.gen(function* () {
          yield* log("ui", `ship-set round ${round}: applying ${shippedCount} match file(s) onto the baseline worktree`);
          yield* revalidate(options.revalidateLease);
          const apply = yield* cli(["git", "apply", patchPath], worktreeDir);
          if (apply.exitCode !== 0) return yield* prError(`Ship-set patch did not apply cleanly (${apply.exitCode}): ${outputTail(apply.stderr, 2000)}`);
          const build = yield* cli(["ninja", "changes_all"], worktreeDir);
          if (build.exitCode !== 0) return yield* prError(`Ship-set build failed (${build.exitCode}): ${outputTail(build.stderr || build.stdout, 4000)}`);
          const report = yield* fromPromise(() => readRegressionReport(resolve(worktreeDir, "build/GALE01/report_changes.json"), "ship set", 0));
          // Upstream CI parity: the patched tree must also pass the Issues lint.
          const issues = yield* checkCodeIssuesEffect(worktreeDir);
          if (issues.status === "unavailable") yield* log("ui", `ship-set round ${round}: code-issues check skipped — ${outputTail(issues.output, 300)}`);
          if (issues.status === "issues") yield* log("ui", `ship-set round ${round}: code issues in ${issues.files.join(", ") || "(unattributed)"}\n${outputTail(issues.output, 2000)}`);
          return { report, issues };
        }),
        // Restore the cached worktree to its pristine base state for reuse.
        Effect.gen(function* () {
          yield* revalidate(options.revalidateLease);
          yield* cli(["git", "reset", "--hard", baseSha], worktreeDir);
          yield* revalidate(options.revalidateLease);
          yield* cli(["git", "clean", "-fd", "--", "src", "include", "config"], worktreeDir);
        }),
      );

      const { credit, heldFiles, certifiedRepairs } = yield* steeringReview(paths, report, stringValue(options.sourceRef), pathspecs);
      const repairs = new Map(certifiedRepairRows(report, certifiedRepairs).map((row) => [row.entry, row.certifiedScore]));
      const clean =
        report.regressions.length === 0 && report.brokenMatches.length === 0 && report.fuzzyRegressions.length === 0 && issues.status === "clean"
        && heldFiles.size === 0;
      if (clean) {
        const status = {
          status: credit.newMatches > 0 ? "pr_ready" : "nothing_to_ship",
          baseSha,
          files: pathspecs.length,
          rounds: round,
          newMatches: credit.newMatches,
          ...credit.steering,
          brokenMatches: 0,
          fuzzyRegressions: 0,
          metricRegressions: 0,
          matchedCodeBytesDelta: credit.matchedCodeBytesDelta,
          issuesCheck: issues.status,
          droppedFiles: Object.fromEntries(droppedFiles),
          shippedFiles: pathspecs,
          patchPath,
          checkedAt: new Date().toISOString(),
        };
        const holdCounts = credit.steering ? `, ${credit.steering.unverifiedMatches} 100% but unverified, ${credit.steering.heldMatches} steering holds` : "";
        yield* log("ui", `ship-set verification: ${status.status} (${status.newMatches} confirmed matches${holdCounts}, ${droppedFiles.size} file(s) dropped for rework)`);
        return yield* writeStatus(status);
      }

      const offenders = new Map<string, string[]>();
      const note = (file: string, reason: string): void => {
        if (!file) return;
        offenders.set(file, [...(offenders.get(file) ?? []), reason]);
      };
      for (const file of issues.files) {
        note(file, "code issue (upstream check-issues lint)");
      }
      // A held function's edit ships with its whole file, so the file drops
      // out even when every verified match beside it is clean.
      for (const [file, reasons] of heldFiles) {
        for (const reason of reasons) note(file, reason);
      }
      for (const entry of [...report.brokenMatches, ...report.fuzzyRegressions]) {
        const certified = repairs.get(entry);
        note(entry.sourcePath || sourcePathFromUnit(entry.unitName), certified === undefined
          ? `${entry.itemName} ${entry.fromPercent.toFixed(2)} -> ${entry.toPercent.toFixed(2)}`
          : `${CERTIFIED_REPAIR_HOLD_REASON}: ${entry.itemName} ${entry.fromPercent.toFixed(2)} -> ${entry.toPercent.toFixed(2)} (certified ${certified.toFixed(2)})`);
      }
      for (const change of report.regressions) {
        note(sourcePathFromUnit(stringValue((change as unknown as JsonObject).name)), `metric ${stringValue((change as unknown as JsonObject).name)}`);
      }
      const remaining = pathspecs;
      const droppable = [...offenders.keys()].filter((file) => remaining.includes(file));
      if (droppable.length === 0) {
        const status = {
          status: "blocked",
          baseSha,
          files: pathspecs.length,
          rounds: round,
          newMatches: credit.newMatches,
          ...(credit.steering ? { ...credit.steering, matchedCodeBytesDelta: credit.matchedCodeBytesDelta } : {}),
          brokenMatches: report.brokenMatches.length,
          fuzzyRegressions: report.fuzzyRegressions.length,
          metricRegressions: report.regressions.length,
          droppedFiles: Object.fromEntries(droppedFiles),
          unattributed: Object.fromEntries(offenders),
          patchPath,
          checkedAt: new Date().toISOString(),
        };
        yield* log("ui", "ship-set verification: blocked — regressions could not be attributed to a shippable file");
        return yield* writeStatus(status);
      }
      for (const file of droppable) {
        droppedFiles.set(file, offenders.get(file) ?? []);
        yield* log("ui", `ship-set round ${round}: dropping ${file} (${(offenders.get(file) ?? []).join("; ")})`);
      }
      pathspecs = pathspecs.filter((file) => !droppable.includes(file));
    }
    return yield* writeStatus({ status: "blocked", baseSha, rounds: 4, droppedFiles: Object.fromEntries(droppedFiles), reason: "regressions persisted after 4 refinement rounds", checkedAt: new Date().toISOString() });
  });

  async function verifyShipSet(
    paths: Context,
    baseline: JsonObject,
    matchPathspecs: string[],
    options: { revalidateLease?: DispatchLeaseRevalidator; sourceRef?: string } = {},
  ): Promise<JsonObject> {
    return runPromise(verifyShipSetEffect(paths, baseline, matchPathspecs, options));
  }

  function remoteOwner(repoRoot: string, remote: string): string {
    const result = spawnSync("git", ["-C", repoRoot, "remote", "get-url", remote], { encoding: "utf8" });
    if (result.status !== 0) return "";
    const match = (result.stdout ?? "").trim().match(/github\.com[:/]([^/]+)\//);
    return match?.[1] ?? "";
  }

  const issueFiles = (output: string): string[] =>
    [...new Set([...output.matchAll(/^\s+((?:src|include)\/\S+) \(\d+\)$/gm)].flatMap((match) => (match[1] ? [match[1]] : [])))];

  const checkCodeIssuesEffect = (worktreeDir: string) => Effect.gen(function* () {
    const checker = deps.codeIssuesChecker;
    if (checker) return yield* fromPromise(() => checker(worktreeDir));
    if (yield* remoteBuildsEnabledEffect) {
      // Optional legacy checker must never start Docker on the harness host.
      return yield* executeBuildTaskEffect<{ exitCode: number; stdout: string; stderr: string }>(worktreeDir, {
        kind: "command", input: { skipConfigure: true, command: ["docker", "run", "--rm", "--platform", "linux/amd64", "--volume", `${worktreeDir}:/input:ro`, CHECK_ISSUES_IMAGE] },
      }).pipe(
        Effect.map((run): CodeIssuesResult => {
          const output = `${run.stdout}\n${run.stderr}`.trim();
          if (run.exitCode === 0) return { status: "clean", output, files: [] };
          if (!/Issues: \d/.test(output)) return { status: "unavailable", output, files: [] };
          return { status: "issues", output, files: issueFiles(output) };
        }),
        Effect.catchCause((cause) => {
          const error = reason(cause);
          return Effect.succeed<CodeIssuesResult>({ status: "unavailable", output: `Daytona issue checker unavailable: ${error instanceof Error ? error.message : String(error)}`, files: [] });
        }),
      );
    }
    if (dockerAvailable === null) {
      dockerAvailable = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
    }
    if (!dockerAvailable) {
      const unavailable: CodeIssuesResult = { status: "unavailable", output: "docker is not available; upstream CI will still run the Issues check", files: [] };
      return unavailable;
    }
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const gid = typeof process.getgid === "function" ? process.getgid() : 0;
    const run = yield* cli([
      "docker", "run", "--rm",
      "--platform", "linux/amd64",
      "--user", `${uid}:${gid}`,
      "--volume", `${worktreeDir}:/input:ro`,
      CHECK_ISSUES_IMAGE,
    ]);
    const output = `${run.stdout}\n${run.stderr}`.trim();
    const result: CodeIssuesResult = run.exitCode === 0
      ? { status: "clean", output, files: [] }
      // The checker prints an issue tree with per-file counts; anything else
      // (daemon hiccup, image pull failure) is infrastructure, not a verdict.
      : !/Issues: \d/.test(output)
        ? { status: "unavailable", output, files: [] }
        : { status: "issues", output, files: issueFiles(output) };
    return result;
  });

  async function checkCodeIssues(worktreeDir: string): Promise<CodeIssuesResult> {
    return runPromise(checkCodeIssuesEffect(worktreeDir));
  }

  interface VerifyPrSliceParams { paths: Context; sourceRef?: string; baseSha: string; baselineWorktree: string; files: string[]; supportFiles?: string[]; patchPath: string; revalidateLease?: DispatchLeaseRevalidator }

  const verifyPrSliceInBaselineEffect = (params: VerifyPrSliceParams) => Effect.gen(function* () {
    const allFiles = manifestFiles(params.files, params.supportFiles);
    const includeArgs = allFiles.map((file) => `--include=${file}`);
    const verified = yield* tryFinally(
      Effect.gen(function* () {
        yield* revalidate(params.revalidateLease);
        const apply = yield* cli(["git", "apply", ...includeArgs, params.patchPath], params.baselineWorktree);
        if (apply.exitCode !== 0) return yield* prError(`Slice patch did not apply (${apply.exitCode}): ${outputTail(apply.stderr, 1500)}`);
        const build = yield* cli(["ninja", "changes_all"], params.baselineWorktree);
        if (build.exitCode !== 0) return yield* prError(`Slice build failed (${build.exitCode}): ${outputTail(build.stderr || build.stdout, 3000)}`);
        const report = yield* fromPromise(() => readRegressionReport(resolve(params.baselineWorktree, "build/GALE01/report_changes.json"), "slice isolation", 0));
        const issues: CodeIssuesResult = report.regressions.length === 0 && report.brokenMatches.length === 0 && report.fuzzyRegressions.length === 0
          ? yield* checkCodeIssuesEffect(params.baselineWorktree)
          : { status: "unavailable", output: "skipped — slice regressed in isolation", files: [] };
        return { report, issues };
      }),
      Effect.gen(function* () {
        yield* revalidate(params.revalidateLease);
        const reset = yield* cli(["git", "reset", "--hard", params.baseSha], params.baselineWorktree);
        const cleanPaths = params.supportFiles?.length
          ? dedupeStrings(["src", "include", "config", ...params.supportFiles])
          : ["src", "include", "config"];
        yield* revalidate(params.revalidateLease);
        const clean = yield* cli(["git", "clean", "-fd", "--", ...cleanPaths], params.baselineWorktree);
        if (reset.exitCode !== 0 || clean.exitCode !== 0) {
          return yield* prError(
            `Slice verification could not restore pristine baseline ${params.baseSha.slice(0, 10)} ` +
            `(reset=${String(reset.exitCode)}, clean=${String(clean.exitCode)}).`,
          );
        }
      }),
    );
    const report = verified.report;
    let issues = verified.issues;
    if (issues.status === "issues") {
      // The upstream image reports issues already present on pristine master
      // (e.g. types.h static_asserts); a slice only fails on issues it adds.
      const patchedEntries = issueEntries(issues.output);
      if (patchedEntries.length === 0) {
        return yield* prError("Slice Issues output could not be parsed for pristine-master parity; refusing to classify it as a new clang issue.");
      }
      const baselineIssues = yield* checkCodeIssuesEffect(params.baselineWorktree);
      if (baselineIssues.status === "issues" || baselineIssues.status === "clean") {
        const pristineCounts = new Map<string, number>();
        const baselineEntries = issueEntries(baselineIssues.output);
        if (baselineIssues.status === "issues" && baselineEntries.length === 0) {
          return yield* prError("Pristine baseline Issues output could not be parsed; refusing to guess slice/master clang parity.");
        }
        for (const entry of baselineEntries) pristineCounts.set(entry, (pristineCounts.get(entry) ?? 0) + 1);
        const added = patchedEntries.filter((entry) => {
          const remaining = pristineCounts.get(entry) ?? 0;
          if (remaining <= 0) return true;
          pristineCounts.set(entry, remaining - 1);
          return false;
        });
        if (added.length === 0) {
          issues = {
            status: "clean",
            output: `master-parity: every reported issue is pre-existing on pristine ${params.baseSha.slice(0, 10)}\n${outputTail(issues.output, 1200)}`,
            files: [],
          };
        } else {
          issues = { ...issues, output: `new vs pristine baseline:\n${added.join("\n")}\n\nfull output:\n${issues.output}` };
        }
      }
    }
    const validation = yield* sliceValidationSummaryEffect(report, issues, params.paths, params.sourceRef, allFiles);
    return { report, issues, validation };
  });

  async function verifyPrSliceInBaseline(params: VerifyPrSliceParams): Promise<{ issues: CodeIssuesResult; report: RegressionReport; validation: JsonObject }> {
    return runPromise(verifyPrSliceInBaselineEffect(params));
  }

  // Flatten a check-issues tree into "file :: message" entries, ignoring line
  // numbers so unrelated edits in the same header do not shift parity.
  function issueEntries(output: string): string[] {
    const entries: string[] = [];
    let file = "";
    for (const line of output.split("\n")) {
      const fileMatch = line.match(/^\s+((?:src|include)\/\S+) \(\d+\)$/);
      if (fileMatch) {
        file = fileMatch[1] ?? "";
        continue;
      }
      const issueMatch = line.match(/^\s+\d+:\d+: (.+)$/);
      if (issueMatch && file) entries.push(`${file} :: ${(issueMatch[1] ?? "").trim()}`);
    }
    return entries.sort();
  }

  /** `files` is the slice's shipped manifest; a held function's edit in any of them rejects the slice. */
  const sliceValidationSummaryEffect = (report: RegressionReport, issues: CodeIssuesResult, paths: Context, sourceRef = "", files: string[] = []) => Effect.gen(function* () {
    const { credit, heldFiles, certifiedRepairs } = yield* steeringReview(paths, report, sourceRef, files);
    const repairs = certifiedRepairRows(report, certifiedRepairs).map(({ entry, certifiedScore }) => ({
      target: `${entry.unitName}::${entry.itemName}`, fromPercent: entry.fromPercent, toPercent: entry.toPercent, certifiedScore, reason: CERTIFIED_REPAIR_HOLD_REASON,
    }));
    const regressions = report.regressions.length + report.brokenMatches.length + report.fuzzyRegressions.length;
    const status = regressions > 0 || issues.status === "issues" || heldFiles.size > 0
      ? "failed"
      : credit.steering && credit.steering.heldMatches > 0 && credit.newMatches === 0
        ? "nothing_to_ship"
        : issues.status === "unavailable" ? "warning" : "passed";
    const summary: JsonObject = {
      status,
      checkedAt: new Date().toISOString(),
      newMatches: credit.newMatches,
      ...credit.steering,
      regressions,
      brokenMatches: report.brokenMatches.length,
      fuzzyRegressions: report.fuzzyRegressions.length,
      metricRegressions: report.regressions.length,
      matchedCodeBytesDelta: credit.matchedCodeBytesDelta,
      ...(credit.steering ? { steeringHeldFiles: Object.fromEntries(heldFiles), certifiedRepairs: repairs } : {}),
      issuesCheck: issues.status,
      issuesFiles: issues.files,
      issuesOutput: issues.status === "clean" ? "" : outputTail(issues.output, 1200),
    };
    return summary;
  });

  async function sliceValidationSummary(report: RegressionReport, issues: CodeIssuesResult, paths: Context, sourceRef = "", files: string[] = []): Promise<JsonObject> {
    return runPromise(sliceValidationSummaryEffect(report, issues, paths, sourceRef, files));
  }

  /** The reason a slice is not locally ready, or null when its validation passed (or only warned). */
  function sliceNotReadyMessage(branch: string, validation: JsonObject): string | null {
    if (stringValue(validation.status) === "passed" || stringValue(validation.status) === "warning") return null;
    const heldFiles = Object.keys(asObject(validation.steeringHeldFiles));
    if (heldFiles.length > 0) {
      return `Slice ${branch} is not locally ready: its patch ships held steering edits in ${heldFiles.join(", ")}; move the held functions out or certify them first.`;
    }
    const repairs = Array.isArray(validation.certifiedRepairs) ? validation.certifiedRepairs.map(asObject) : [];
    if (repairs.length > 0) {
      return `Slice ${branch} is not locally ready: ${repairs.length} ${CERTIFIED_REPAIR_HOLD_REASON} (${
        repairs.map((row) => `${stringValue(row.target)} ${numberValue(row.toPercent)}%`).join(", ")}).`;
    }
    if (stringValue(validation.status) === "nothing_to_ship") {
      return `Slice ${branch} is not locally ready: nothing to ship (${numberValue(validation.unverifiedMatches)} 100% but unverified, ${numberValue(validation.heldMatches)} steering holds).`;
    }
    return `Slice ${branch} is not locally ready: ${numberValue(validation.brokenMatches)} broken · ${numberValue(validation.fuzzyRegressions)} fuzzy · ${numberValue(validation.metricRegressions)} metric · ${stringValue(validation.issuesCheck)} issues.`;
  }

  const assertSliceVerificationCleanEffect = (branch: string, validation: JsonObject) => {
    const message = sliceNotReadyMessage(branch, validation);
    return message === null ? Effect.void : Effect.fail(prError(message));
  };

  function assertSliceVerificationClean(branch: string, validation: JsonObject): void {
    runSync(assertSliceVerificationCleanEffect(branch, validation));
  }

  interface ReadyLocalPrSourceParams { baseSha: string; branch: string; files: string[]; supportFiles?: string[]; record: JsonObject; repoRoot: string; stateDir: string }

  const readyLocalPrSourceEffect = (params: ReadyLocalPrSourceParams) => Effect.gen(function* () {
    const local = asObject(params.record.local);
    const worktreePath = stringValue(local.worktreePath);
    const localStatus = stringValue(local.status);
    const localBranchRecord = isLocalBranchPrRecord(params.record);

    if (localStatus !== "ready" && !localBranchRecord) return null;
    if (localStatus === "ready" && (!worktreePath || !existsSync(resolve(worktreePath, ".git")))) {
      yield* fromSync(() => updatePrRecord(params.stateDir, params.branch, (record) => ({
        ...record,
        local: {
          ...asObject(record.local),
          status: localBranchRecord ? "local_only" : "blocked",
          error: worktreePath ? `Local PR worktree is missing at ${worktreePath}.` : "Local PR worktree path is missing.",
        },
      })));
      if (!localBranchRecord) return null;
    }

    if (worktreePath && existsSync(resolve(worktreePath, ".git"))) {
      const status = yield* git(worktreePath, ["status", "--porcelain"], { check: false });
      if (status.exitCode !== 0) return yield* prError(`Unable to inspect local PR worktree for ${params.branch}: ${outputTail(status.stderr || status.stdout, 1200)}`);
      if (status.stdout.trim()) {
        const message = `Local PR worktree for ${params.branch} has uncommitted changes at ${worktreePath}. Commit or stash them before opening a draft.`;
        yield* fromSync(() => updatePrRecord(params.stateDir, params.branch, (record) => ({
          ...record,
          local: {
            ...asObject(record.local),
            status: "dirty",
            error: message,
          },
        })));
        return yield* prError(message);
      }

      const currentBranch = yield* git(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"], { failureHint: `Unable to read local PR worktree branch for ${params.branch}` });
      if (currentBranch.stdout.trim() !== params.branch) {
        return yield* prError(`Local PR worktree for ${params.branch} is checked out to ${currentBranch.stdout.trim() || "(detached)"}. Check out ${params.branch} before opening.`);
      }
    }

    if (!(yield* fromSync(() => branchExists(params.repoRoot, params.branch)))) return null;
    const sourceRepo = worktreePath && existsSync(resolve(worktreePath, ".git")) ? worktreePath : params.repoRoot;
    const head = yield* git(params.repoRoot, ["rev-parse", params.branch], { failureHint: `Unable to read local PR branch HEAD for ${params.branch}` });
    const commitSha = head.stdout.trim();
    const diffBase = yield* fromSync(() => localBranchDiffBase(params.repoRoot, params.baseSha, params.branch));
    const allFiles = manifestFiles(params.files, params.supportFiles);
    const changed = yield* git(params.repoRoot, ["diff", "--name-only", `${diffBase}..${params.branch}`], { failureHint: `Unable to inspect local PR diff for ${params.branch}` });
    const changedFiles = changed.stdout.split("\n").map((file) => file.trim()).filter(Boolean);
    if (changedFiles.length === 0) return yield* prError(`Local PR branch ${params.branch} has no committed diff from ${diffBase.slice(0, 10)}.`);
    const manifest = new Set(allFiles);
    const outsideManifest = changedFiles.filter((file) => !manifest.has(file));
    if (outsideManifest.length > 0) {
      const manifestLabel = params.supportFiles?.length ? "PR manifest (files + declared support files)" : "PR manifest";
      return yield* prError(`Local PR branch ${params.branch} changes file(s) outside the ${manifestLabel}: ${outsideManifest.slice(0, 8).join(", ")}${outsideManifest.length > 8 ? `, +${outsideManifest.length - 8} more` : ""}. Re-plan or move those edits before opening.`);
    }

    const patchDir = resolve(params.stateDir, "pr_handoff", "local_patches");
    yield* fromSync(() => mkdirSync(patchDir, { recursive: true }));
    const patchPath = resolve(patchDir, `${prBranchPathSlug(params.branch)}.patch`);
    const diff = yield* git(params.repoRoot, ["diff", "--binary", `${diffBase}..${params.branch}`, "--", ...allFiles], { failureHint: `Unable to write local PR patch for ${params.branch}` });
    if (!diff.stdout.trim()) return yield* prError(`Local PR worktree for ${params.branch} produced an empty manifest diff.`);
    yield* fromSync(() => writeFileSync(patchPath, diff.stdout, "utf8"));

    const source: JsonObject = {
      commitSha,
      diffBase,
      patchPath,
      source: sourceRepo === worktreePath ? "local_worktree" : "local_branch",
      worktreePath: sourceRepo === worktreePath ? worktreePath : "",
    };
    return source;
  });

  async function readyLocalPrSource(params: ReadyLocalPrSourceParams): Promise<JsonObject | null> {
    return runPromise(readyLocalPrSourceEffect(params));
  }

  interface PrepareLocalPrWorkspaceParams {
    baseSha: string;
    branch: string;
    files: string[];
    supportFiles?: string[];
    force: boolean;
    patchPath: string;
    record: JsonObject;
    repoRoot: string;
    revalidateLease?: DispatchLeaseRevalidator;
    runId: string;
    stateDir: string;
    title: string;
  }

  const prepareLocalPrWorkspaceEffect = (params: PrepareLocalPrWorkspaceParams) => Effect.gen(function* () {
    const local = asObject(params.record.local);
    const existingWorktree = stringValue(local.worktreePath);
    const worktreePath = existingWorktree || prWorkspacePath(params.stateDir, params.runId, params.branch);
    if (stringValue(local.status) === "ready" && worktreePath && existsSync(resolve(worktreePath, ".git"))) {
      const ready: JsonObject = {
        ...params.record,
        local: { ...local, status: "ready", branch: params.branch, worktreePath },
      };
      return ready;
    }
    if (existsSync(worktreePath) && !params.force) {
      return yield* prError(`Local worktree already exists at ${worktreePath}. Inspect it or rerun with force before overwriting local PR workspace state.`);
    }

    yield* fromSync(() => mkdirSync(dirname(worktreePath), { recursive: true }));
    if (!existsSync(resolve(worktreePath, ".git"))) {
      yield* revalidate(params.revalidateLease);
      yield* git(params.repoRoot, ["worktree", "prune"], { check: false });
      yield* revalidate(params.revalidateLease);
      const add = yield* git(params.repoRoot, ["worktree", "add", "-B", params.branch, worktreePath, params.baseSha], { check: false });
      if (add.exitCode !== 0) return yield* prError(`git worktree add failed (${add.exitCode}): ${outputTail(add.stderr || add.stdout, 1500)}`);
    } else if (params.force) {
      yield* revalidate(params.revalidateLease);
      const checkout = yield* git(worktreePath, ["checkout", "-B", params.branch, params.baseSha], { check: false });
      if (checkout.exitCode !== 0) return yield* prError(`git checkout failed in local PR worktree (${checkout.exitCode}): ${outputTail(checkout.stderr || checkout.stdout, 1500)}`);
      yield* revalidate(params.revalidateLease);
      yield* git(worktreePath, ["reset", "--hard", params.baseSha], { check: false });
      yield* revalidate(params.revalidateLease);
      yield* git(worktreePath, ["clean", "-fd", "--", "src", "include", "config"], { check: false });
    }

    const origSource = resolve(params.repoRoot, "orig");
    yield* revalidate(params.revalidateLease);
    if (existsSync(origSource)) yield* fromSync(() => linkMissingFiles(origSource, resolve(worktreePath, "orig")));

    const allFiles = manifestFiles(params.files, params.supportFiles);
    const includeArgs = allFiles.map((file) => `--include=${file}`);
    yield* revalidate(params.revalidateLease);
    const apply = yield* cli(["git", "apply", "--index", ...includeArgs, params.patchPath], worktreePath);
    if (apply.exitCode !== 0) return yield* prError(`Patch apply failed in the local PR worktree (${apply.exitCode}): ${outputTail(apply.stderr, 1500)}`);
    yield* revalidate(params.revalidateLease);
    const commit = yield* cli(["git", "commit", "-m", params.title], worktreePath);
    if (commit.exitCode !== 0) return yield* prError(`git commit failed in the local PR worktree (${commit.exitCode}): ${outputTail(commit.stderr || commit.stdout, 1500)}`);
    const head = yield* git(worktreePath, ["rev-parse", "HEAD"], { failureHint: "Unable to read local PR worktree HEAD" });
    const prepared: JsonObject = {
      ...params.record,
      local: {
        ...local,
        status: "ready",
        branch: params.branch,
        worktreePath,
        commitSha: head.stdout.trim(),
        preparedAt: new Date().toISOString(),
        error: "",
      },
    };
    return prepared;
  });

  async function prepareLocalPrWorkspace(params: PrepareLocalPrWorkspaceParams): Promise<JsonObject> {
    return runPromise(prepareLocalPrWorkspaceEffect(params));
  }

  interface PublishPatchToForkParams { baseSha: string; branch: string; files: string[]; supportFiles?: string[]; patchPath: string; repoRoot: string; revalidateLease?: DispatchLeaseRevalidator; title: string }

  const publishPatchToForkEffect = (params: PublishPatchToForkParams) => Effect.gen(function* () {
    const allFiles = manifestFiles(params.files, params.supportFiles);
    const includeArgs = allFiles.map((file) => `--include=${file}`);
    const worktreeDir = resolve(tmpdir(), `melee-pr-${params.branch.replace(/[^A-Za-z0-9_.-]+/g, "-")}`);
    yield* revalidate(params.revalidateLease);
    if (existsSync(worktreeDir)) yield* cli(["git", "worktree", "remove", "--force", worktreeDir], params.repoRoot);
    yield* revalidate(params.revalidateLease);
    const add = yield* cli(["git", "worktree", "add", "-B", params.branch, worktreeDir, params.baseSha], params.repoRoot);
    if (add.exitCode !== 0) return yield* prError(`git worktree add failed (${add.exitCode}): ${outputTail(add.stderr, 1500)}`);
    yield* tryFinally(
      Effect.gen(function* () {
        yield* revalidate(params.revalidateLease);
        const apply = yield* cli(["git", "apply", "--index", ...includeArgs, params.patchPath], worktreeDir);
        if (apply.exitCode !== 0) return yield* prError(`Patch apply failed in the PR worktree (${apply.exitCode}): ${outputTail(apply.stderr, 1500)}`);
        yield* revalidate(params.revalidateLease);
        const commit = yield* cli(["git", "commit", "-m", params.title], worktreeDir);
        if (commit.exitCode !== 0) return yield* prError(`git commit failed (${commit.exitCode}): ${outputTail(commit.stderr || commit.stdout, 1500)}`);
        yield* revalidate(params.revalidateLease);
        const push = yield* cli(["git", "push", "--force-with-lease", "-u", "fork", params.branch], worktreeDir);
        if (push.exitCode !== 0) return yield* prError(`git push failed (${push.exitCode}): ${outputTail(push.stderr, 1500)}`);
      }),
      Effect.gen(function* () {
        yield* revalidate(params.revalidateLease);
        yield* cli(["git", "worktree", "remove", "--force", worktreeDir], params.repoRoot);
      }),
    );
  });

  async function publishPatchToFork(params: PublishPatchToForkParams): Promise<void> {
    return runPromise(publishPatchToForkEffect(params));
  }

  interface VerifySupportMergeOrderParams {
    repoRoot: string;
    branch: string;
    sliceId: string;
    files: string[];
    supportFiles: string[];
    others: Array<{ branch: string; sliceId: string; files: string[]; supportFiles: string[] }>;
  }

  const verifySupportMergeOrderEffect = (params: VerifySupportMergeOrderParams) => Effect.gen(function* () {
    let checkedPairs = 0;
    const skipped: JsonObject[] = [];
    for (const other of params.others) {
      if (other.branch === params.branch) continue;
      const otherFiles = new Set([...other.files, ...other.supportFiles]);
      const otherSupportFiles = new Set(other.supportFiles);
      const overlap = dedupeStrings([
        ...params.supportFiles.filter((file) => otherFiles.has(file)),
        ...params.files.filter((file) => otherSupportFiles.has(file)),
      ]);
      if (overlap.length === 0) continue;
      if (!(yield* fromSync(() => branchExists(params.repoRoot, params.branch)))) {
        return yield* prError(
          `Merge-order verification cannot resolve slice ${params.sliceId} (branch ${params.branch}) while checking ` +
          `prepared slice ${other.sliceId}; shared support file(s): ${overlap.join(", ")}.`,
        );
      }
      if (!(yield* fromSync(() => branchExists(params.repoRoot, other.branch)))) {
        return yield* prError(
          `Merge-order verification cannot resolve prepared slice ${other.sliceId} (branch ${other.branch}) while checking ` +
          `slice ${params.sliceId} (branch ${params.branch}); shared support file(s): ${overlap.join(", ")}.`,
        );
      }

      const [forward, reverse] = yield* fromPromise(() => Promise.all([
        runGit(params.repoRoot, ["merge-tree", "--write-tree", "--name-only", params.branch, other.branch], { check: false }),
        runGit(params.repoRoot, ["merge-tree", "--write-tree", "--name-only", other.branch, params.branch], { check: false }),
      ]));
      const unsupported = [forward, reverse].find((result) => result.exitCode !== 0 && result.exitCode !== 1);
      if (unsupported) {
        return yield* prError(
          `Merge-order verification requires git >= 2.38 with \`merge-tree --write-tree\` (git merge-tree exited ${String(unsupported.exitCode)} for slices ${params.sliceId} and ${other.sliceId}).`,
        );
      }
      const conflictedFiles = dedupeStrings(
        [forward, reverse]
          .filter((result) => result.exitCode === 1)
          .flatMap((result) => {
            const lines = result.stdout.split("\n");
            const oidLine = lines.findIndex((line) => line.trim().length > 0);
            if (oidLine < 0) return [];
            const files: string[] = [];
            for (const line of lines.slice(oidLine + 1)) {
              const trimmed = line.trim();
              if (!trimmed) {
                if (files.length > 0) break;
                continue;
              }
              files.push(trimmed.includes("\t") ? trimmed.slice(trimmed.lastIndexOf("\t") + 1) : trimmed);
            }
            return files;
          }),
      );
      if (forward.exitCode === 1 || reverse.exitCode === 1) {
        const conflictList = conflictedFiles.length > 0 ? conflictedFiles.join(", ") : overlap.join(", ");
        return yield* prError(
          `Merge-order conflict: slice ${params.sliceId} (branch ${params.branch}) and slice ${other.sliceId} (branch ${other.branch}) both change ${conflictList} with non-identical, overlapping hunks. Per the cross-module ruling, shared foreign-file hunks must be byte-identical mirrors or zero-overlap.`,
        );
      }
      const forwardTree = forward.stdout.split("\n").map((line) => line.trim()).find((line) => /^[0-9a-f]{40,64}$/i.test(line));
      const reverseTree = reverse.stdout.split("\n").map((line) => line.trim()).find((line) => /^[0-9a-f]{40,64}$/i.test(line));
      if (!forwardTree || !reverseTree) {
        return yield* prError(
          `Merge-order verification produced no result tree for slices ${params.sliceId} and ${other.sliceId}; ` +
          `shared support file(s): ${overlap.join(", ")}.`,
        );
      }
      if (forwardTree !== reverseTree) {
        return yield* prError(
          `Merge-order result mismatch: slice ${params.sliceId} (branch ${params.branch}) and slice ${other.sliceId} ` +
          `(branch ${other.branch}) produce different trees in opposite orders for ${overlap.join(", ")}. ` +
          "Shared foreign-file changes must be byte-identical mirrors or zero-overlap.",
        );
      }
      checkedPairs += 1;
    }
    const result: JsonObject = { checkedPairs, conflicts: [], skipped };
    return result;
  });

  async function verifySupportMergeOrder(params: VerifySupportMergeOrderParams): Promise<JsonObject> {
    return runPromise(verifySupportMergeOrderEffect(params));
  }

  return {
    assertSliceVerificationClean,
    assertSliceVerificationCleanEffect,
    checkCodeIssues,
    checkCodeIssuesEffect,
    ensureOpenPrBaseline,
    ensureOpenPrBaselineEffect,
    prepareLocalPrWorkspace,
    prepareLocalPrWorkspaceEffect,
    publishPatchToFork,
    publishPatchToForkEffect,
    readyLocalPrSource,
    readyLocalPrSourceEffect,
    rebuildProductionBaseline,
    rebuildProductionBaselineEffect,
    remoteOwner,
    sliceValidationSummary,
    sliceValidationSummaryEffect,
    verifyPrSliceInBaseline,
    verifyPrSliceInBaselineEffect,
    verifySupportMergeOrder,
    verifySupportMergeOrderEffect,
    verifyShipSet,
    verifyShipSetEffect,
  };
}
