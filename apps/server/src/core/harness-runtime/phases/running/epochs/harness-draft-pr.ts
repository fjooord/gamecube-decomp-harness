import { getHarnessStateEffect } from "@server/core/harness-state/state.js";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { recordDashboardArtifactEffect, type StateStore } from "@server/core/orchestrator-state";
import { packageRoot } from "@server/core/knowledge/paths.js";
import { branchSteeringHolds, type SteeringPrHold } from "@server/core/harness-runtime/phases/pr/checkpoint/steering-holds.js";
import { gameSteeringGate } from "@server/core/tools/steering-gate.js";
import {
  hostEditScopeRunner,
  hostEditScopeScriptPath,
  orderingActive,
  orderingEnforced,
  prScopeSummary,
  runPrScopeCheckEffect,
  type EditScopeOrderingPolicy,
  type EditScopeRunner,
  type OrderingMode,
  type PrScopeSummary,
} from "@server/core/validation/edit-scope/edit-scope.js";
import { fromPromise, fromSync, runPromise, tryCatch, type Rejected } from "@server/core/shared/run";
import { Data, Effect, Schema } from "effect"

/** A draft PR publication step failed; the publish records it as a `failed` result. */
export class HarnessDraftPrError extends Data.TaggedError("HarnessDraftPrError")<{ readonly message: string }> {}

const draftPrError = (message: string) => new HarnessDraftPrError({ message });

export const HARNESS_DRAFT_PR_ARTIFACT_TYPE = "harness_draft_pr";
export const HARNESS_DRAFT_PR_ARTIFACT_KEY = "current";
export const DEFAULT_HARNESS_DRAFT_PR_TITLE = "GameCube Decomp Harness Session";
export const DEFAULT_HARNESS_DRAFT_PR_BODY = `Work in Progress AI Decomp Session

Please use this to improve upon other matches and whatnot for your work.

**Note for users and AI agents:** Please mention this PR when pulling from it so there is a canonical record and maintainers know that any work came from this PR and are careful so slop code does not get merged in.`;

export const HarnessDraftPrCommandResult = Schema.Struct({
  exitCode: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  stdout: Schema.mutableKey(Schema.String),
  stderr: Schema.mutableKey(Schema.String)
})
export type HarnessDraftPrCommandResult = typeof HarnessDraftPrCommandResult.Type

export type HarnessDraftPrCommandRunner = (cwd: string, command: string[]) => Promise<HarnessDraftPrCommandResult>;

// HarnessDraftPrPublishInput stays a TypeScript type: it uses the imported type EditScopeOrderingPolicy.
export interface HarnessDraftPrPublishInput {
  baseRef?: string | null;
  body?: string;
  commitSha?: string | null;
  epochOrdinal?: number | null;
  epochLabel?: string | null;
  matchedCodePercent?: number | null;
  gameId?: string | null;
  /**
   * The game's order-and-scope policy. Absent, null or `off` publishes exactly
   * as before; `shadow` records the PR scope check; `enforce` refuses to push
   * a rejected range (`scope_refused`).
   */
  ordering?: EditScopeOrderingPolicy | null;
  qaGate?: Record<string, unknown> | null;
  regressions?: Record<string, unknown> | null;
  repoRoot: string;
  runId: string;
  savePointId?: string | null;
  stateDir: string;
  /**
   * The game's `matching.steeringGate`; omitted, the game's current
   * configuration. Shadow or enforce: the body lists every function the branch
   * may not present as a match (steering-holds.ts `branchSteeringHolds`).
   */
  steeringGate?: string | null;
  store: StateStore;
  title?: string;
  /**
   * `--unused-checks FILE` for the PR scope check: the integrated certificates
   * on the branch, re-validated at the published head (`preparePrUnusedChecks`).
   */
  unusedChecksPath?: string | null;
  /** Certificates dropped as stale at the published head; recorded as scope warnings. */
  unusedChecksStale?: string[] | null;
}

// HarnessDraftPrPublishDeps stays a TypeScript type: it uses HarnessDraftPrCommandRunner, which stays a TypeScript type.
export interface HarnessDraftPrPublishDeps {
  runCommand?: HarnessDraftPrCommandRunner;
  /** Runs `edit_scope.py pr`; defaults to the host toolpack copy. */
  editScopeRunner?: EditScopeRunner;
}

// HarnessDraftPrScopeCheck stays a TypeScript type: it uses the imported type PrScopeSummary.
/** The PR scope check bound to the exact SHA it covered (and that was, or would have been, pushed). */
export interface HarnessDraftPrScopeCheck extends PrScopeSummary {
  mode: OrderingMode;
  headSha: string;
  unusedChecksPath: string | null;
  baseRef: string;
  artifactPath: string | null;
  durationMs: number;
}

// HarnessDraftPrPublishResult stays a TypeScript type: it uses HarnessDraftPrScopeCheck, which stays a TypeScript type.
export interface HarnessDraftPrPublishResult {
  baseBranch: string;
  baseRef: string;
  bodyPath?: string | null;
  branch?: string | null;
  commitSha?: string | null;
  created: boolean;
  draft?: boolean | null;
  epochLabel?: string | null;
  error?: string | null;
  forkOwner?: string | null;
  matchedCodePercent?: number | null;
  prNumber?: number | null;
  gameId?: string | null;
  qaGate?: Record<string, unknown> | null;
  reason?: string | null;
  regressions?: Record<string, unknown> | null;
  repoSlug?: string | null;
  runId: string;
  savePointId?: string | null;
  harnessId?: string | null;
  /** Present when the game's ordering is shadow or enforce. */
  scopeCheck?: HarnessDraftPrScopeCheck | null;
  /** Steering-gated games: functions at the published head the PR body marks as not verified matches. */
  steeringHolds?: Array<Pick<SteeringPrHold, "unit" | "symbol" | "reason">> | null;
  /**
   * `scope_refused`: enforce mode, the PR scope check rejected the range or
   * could not run. Nothing was pushed and GitHub was not touched; the range is
   * unpublished and a later boundary retries it.
   */
  status: "created" | "failed" | "scope_refused" | "skipped" | "updated";
  title: string;
  url?: string | null;
}

const GithubPull = Schema.Struct({
  draft: Schema.mutableKey(Schema.NullOr(Schema.Boolean)),
  number: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  state: Schema.mutableKey(Schema.String),
  url: Schema.mutableKey(Schema.NullOr(Schema.String))
})
type GithubPull = typeof GithubPull.Type

function outputTail(text: string, maxLength = 1500): string {
  if (text.length <= maxLength) return text;
  return text.slice(text.length - maxLength);
}

const parseJson = (value: string, label: string): Effect.Effect<unknown, HarnessDraftPrError> =>
  Effect.try({
    try: (): unknown => JSON.parse(value),
    catch: (error) => draftPrError(`${label} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`),
  });

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function numberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function parseGithubRepoSlug(remoteUrl: string): string {
  const match = remoteUrl.trim().match(/github\.com[:/]([^/]+\/[^/.]+)(?:\.git)?$/);
  return match?.[1] ?? "";
}

function parseGithubOwner(remoteUrl: string): string {
  const match = remoteUrl.trim().match(/github\.com[:/]([^/]+)\//);
  return match?.[1] ?? "";
}

function normalizeBaseBranch(baseRef: string): string {
  const trimmed = baseRef.trim() || "origin/master";
  const withoutHeads = trimmed.replace(/^refs\/heads\//, "");
  const remoteMatch = withoutHeads.match(/^refs\/remotes\/[^/]+\/(.+)$/);
  if (remoteMatch?.[1]) return remoteMatch[1];
  const commonRemoteMatch = withoutHeads.match(/^(?:origin|upstream)\/(.+)$/);
  return commonRemoteMatch?.[1] ?? withoutHeads;
}

function draftPrBody(): string {
  return DEFAULT_HARNESS_DRAFT_PR_BODY;
}

const MAX_LISTED_STEERING_HOLDS = 200;

/**
 * The body section for functions at 100% that are not verified matches. It is
 * rebuilt from the current holds on every publish, so a function cleared since
 * leaves the list and one held since joins it.
 */
function steeringHoldsBodySection(holds: readonly SteeringPrHold[]): string {
  if (holds.length === 0) return "";
  const listed = holds.slice(0, MAX_LISTED_STEERING_HOLDS).map((hold) =>
    `- \`${hold.unit}::${hold.symbol}\` (${hold.reason === "unverified_match" ? "100% but unverified" : "rolled back by the steering gate, not re-certified"})`);
  const more = holds.length > listed.length ? [`- ... and ${holds.length - listed.length} more`] : [];
  return [
    "## Not verified matches",
    "",
    `${holds.length} function(s) on this branch may read as 100% but are not verified matches: the steering gate has not certified them. Do not take them as matches.`,
    "",
    ...listed,
    ...more,
  ].join("\n");
}

// defaultRunCommand stays a Promise function: it is the default HarnessDraftPrCommandRunner, a Promise API.
async function defaultRunCommand(cwd: string, command: string[]): Promise<HarnessDraftPrCommandResult> {
  const proc = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stdout, stderr };
}

const runCommandEffect = (runCommand: HarnessDraftPrCommandRunner, cwd: string, command: string[]) =>
  fromPromise(() => runCommand(cwd, command));

const runChecked = (
  runCommand: HarnessDraftPrCommandRunner,
  cwd: string,
  command: string[],
  label: string,
) =>
  Effect.gen(function* () {
    const result = yield* runCommandEffect(runCommand, cwd, command);
    if (result.exitCode !== 0) {
      return yield* draftPrError(`${label} failed (${result.exitCode ?? "signal"}): ${outputTail(result.stderr || result.stdout || "no output")}`);
    }
    return result;
  });

const findOpenPullRequest = (
  runCommand: HarnessDraftPrCommandRunner,
  repoRoot: string,
  repoSlug: string,
  forkOwner: string,
  branch: string,
) =>
  Effect.gen(function* () {
    const head = encodeURIComponent(`${forkOwner}:${branch}`);
    const endpoint = `repos/${repoSlug}/pulls?head=${head}&state=open`;
    const result = yield* runChecked(runCommand, repoRoot, ["gh", "api", endpoint], "gh api pull lookup");
    const parsed = yield* parseJson(result.stdout, "gh api pull lookup");
    if (!Array.isArray(parsed)) return yield* draftPrError("gh api pull lookup returned a non-array payload");
    const first = parsed.map(asObject)[0];
    if (!first) return null;
    const pull: GithubPull = {
      draft: typeof first.draft === "boolean" ? first.draft : null,
      number: numberValue(first.number),
      state: stringValue(first.state),
      url: stringValue(first.html_url, stringValue(first.url)) || null,
    };
    return pull;
  });

const writeDefaultPrBody = (stateDir: string, runId: string, body: string) =>
  Effect.gen(function* () {
    const dir = resolve(stateDir, "harness_draft_pr", runId);
    yield* fromPromise(() => mkdir(dir, { recursive: true }));
    const bodyPath = resolve(dir, "draft_body.md");
    yield* fromPromise(() => writeFile(bodyPath, body.endsWith("\n") ? body : `${body}\n`, "utf8"));
    return bodyPath;
  });

const recordPublication = (input: HarnessDraftPrPublishInput, result: HarnessDraftPrPublishResult) =>
  Effect.as(
    recordDashboardArtifactEffect(input.store, {
      runId: input.runId,
      gameId: input.gameId ?? null,
      artifactType: HARNESS_DRAFT_PR_ARTIFACT_TYPE,
      artifactKey: HARNESS_DRAFT_PR_ARTIFACT_KEY,
      sourcePath: result.bodyPath ?? null,
      sourceLabel: result.status,
      payload: result as unknown as Record<string, unknown>,
    }),
    result,
  );

const publishHarnessDraftPrInner = (
  input: HarnessDraftPrPublishInput,
  deps: HarnessDraftPrPublishDeps & { runCommand: HarnessDraftPrCommandRunner },
) =>
  Effect.gen(function* () {
  const runCommand = deps.runCommand;
  const baseRef = input.baseRef?.trim() || "origin/master";
  const baseBranch = normalizeBaseBranch(baseRef);
  // Ordering off keeps the historical publish byte-for-byte (diff and push of
  // HEAD). Active ordering resolves the head once and checks, diffs and pushes
  // that exact commit, so a HEAD that moves mid-publish cannot slip through.
  const ordering = input.ordering && orderingActive(input.ordering.mode) ? input.ordering : null;

  const branchResult = yield* runChecked(runCommand, input.repoRoot, ["git", "rev-parse", "--abbrev-ref", "HEAD"], "read current branch");
  const branch = branchResult.stdout.trim();
  const gameId = input.gameId;
  if (!gameId) return yield* draftPrError("Draft PR publication requires a selected game");
  const harness = yield* getHarnessStateEffect(input.store.db, gameId);
  if (!harness || harness.history.run_id !== input.runId || resolve(harness.source.worktree) !== resolve(input.repoRoot)) return yield* draftPrError("Draft PR publication requires the owning harness worktree and run");
  if (!branch || branch === "HEAD") return yield* draftPrError("Draft PR publication requires an attached harness branch");
  const harnessId = harness.identity.harness_id;
  const title = input.title?.trim() || `${DEFAULT_HARNESS_DRAFT_PR_TITLE} ${harnessId.slice(0, 8)}`;
  const headSha = ordering
    ? (yield* runChecked(runCommand, input.repoRoot, ["git", "rev-parse", "--verify", `${input.commitSha?.trim() || "HEAD"}^{commit}`], "resolve publication head")).stdout.trim()
    : input.commitSha?.trim()
      || (yield* runChecked(runCommand, input.repoRoot, ["git", "rev-parse", "HEAD"], "read harness HEAD")).stdout.trim();
  if (ordering && !/^[0-9a-f]{40,64}$/.test(headSha)) return yield* draftPrError(`publication head did not resolve to a commit SHA: ${headSha || "empty"}`);
  const diff = yield* runCommandEffect(runCommand, input.repoRoot, ["git", "diff", "--quiet", `${baseRef}...${ordering ? headSha : "HEAD"}`]);
  if (diff.exitCode === 0) {
    return yield* recordPublication(input, {
      baseBranch,
      baseRef,
      branch,
      commitSha: headSha,
      created: false,
      epochLabel: input.epochLabel ?? null,
      matchedCodePercent: input.matchedCodePercent ?? null,
      gameId: input.gameId ?? null,
      qaGate: input.qaGate ?? null,
      reason: "no_diff_from_base",
      regressions: input.regressions ?? null,
      runId: input.runId,
      savePointId: input.savePointId ?? null,
      harnessId,
      status: "skipped",
      title,
    });
  }
  if (diff.exitCode !== 1) {
    return yield* draftPrError(`git diff against ${baseRef} failed (${diff.exitCode ?? "signal"}): ${outputTail(diff.stderr || diff.stdout || "no output")}`);
  }

  const originUrl = (yield* runChecked(runCommand, input.repoRoot, ["git", "remote", "get-url", "origin"], "read origin remote")).stdout.trim();
  const forkUrl = (yield* runChecked(runCommand, input.repoRoot, ["git", "remote", "get-url", "fork"], "read fork remote")).stdout.trim();
  const repoSlug = parseGithubRepoSlug(originUrl);
  const forkOwner = parseGithubOwner(forkUrl);
  if (!repoSlug) return yield* draftPrError(`origin remote is not a GitHub repository URL: ${originUrl}`);
  if (!forkOwner) return yield* draftPrError(`fork remote is not a GitHub repository URL: ${forkUrl}`);

  let scopeCheck: HarnessDraftPrScopeCheck | null = null;
  if (ordering) {
    // Immediately before the push: the check is bound to `headSha`, and only
    // `headSha` is pushed.
    const runner = deps.editScopeRunner ?? hostEditScopeRunner(hostEditScopeScriptPath(packageRoot()), input.repoRoot, ordering);
    const check = yield* runPrScopeCheckEffect({
      runner,
      repo: input.repoRoot,
      base: baseRef,
      head: headSha,
      policy: ordering,
      unusedChecksPath: input.unusedChecksPath ?? null,
      artifactPath: resolve(input.stateDir, "harness_draft_pr", input.runId, `pr_scope_${headSha}.json`),
    });
    const summary = prScopeSummary(check);
    scopeCheck = {
      mode: ordering.mode, headSha, baseRef, unusedChecksPath: input.unusedChecksPath ?? null,
      artifactPath: check.artifactPath ?? null, durationMs: check.durationMs,
      ...summary, warnings: [...summary.warnings, ...(input.unusedChecksStale ?? [])],
    };
    if (orderingEnforced(ordering.mode) && scopeCheck.problem) {
      return yield* recordPublication(input, {
        baseBranch,
        baseRef,
        branch,
        commitSha: headSha,
        created: false,
        epochLabel: input.epochLabel ?? null,
        forkOwner,
        matchedCodePercent: input.matchedCodePercent ?? null,
        gameId: input.gameId ?? null,
        qaGate: input.qaGate ?? null,
        reason: scopeCheck.problem,
        regressions: input.regressions ?? null,
        repoSlug,
        runId: input.runId,
        savePointId: input.savePointId ?? null,
        harnessId,
        scopeCheck,
        status: "scope_refused",
        title,
      });
    }
  }

  yield* runChecked(
    runCommand,
    input.repoRoot,
    ordering
      ? ["git", "push", "--force-with-lease", "fork", `${headSha}:refs/heads/${branch}`]
      : ["git", "push", "--force-with-lease", "-u", "fork", `HEAD:${branch}`],
    "push cycle branch",
  );
  let pull = yield* findOpenPullRequest(runCommand, input.repoRoot, repoSlug, forkOwner, branch);
  // The ancestry callback stays a Promise: branchSteeringHolds (phases/pr) awaits it.
  const steeringGate = input.steeringGate !== undefined ? input.steeringGate : yield* fromSync(() => gameSteeringGate({ gameId }));
  const holds = yield* fromPromise(() => branchSteeringHolds(
    input.store,
    { gameId, steeringGate },
    async (rev) => (await runCommand(input.repoRoot, ["git", "merge-base", "--is-ancestor", rev, headSha])).exitCode === 0,
  ));
  const holdsSection = steeringHoldsBodySection(holds);
  const body = input.body ?? draftPrBody();
  const bodyPath = yield* writeDefaultPrBody(input.stateDir, input.runId, holdsSection ? `${body.trimEnd()}\n\n${holdsSection}` : body);
  let created = false;
  if (!pull) {
    const create = yield* runChecked(
      runCommand,
      input.repoRoot,
      ["gh", "pr", "create", "--repo", repoSlug, "--head", `${forkOwner}:${branch}`, "--base", baseBranch, "--draft", "--title", title, "--body-file", bodyPath],
      "gh pr create",
    );
    const url = create.stdout.trim().split("\n").filter(Boolean).at(-1) ?? "";
    const number = numberValue(url.match(/\/pull\/(\d+)/)?.[1]);
    pull = { draft: true, number, state: "open", url: url || null };
    created = true;
  } else {
    yield* runChecked(
      runCommand,
      input.repoRoot,
      ["gh", "pr", "edit", String(pull.number ?? pull.url ?? ""), "--repo", repoSlug, "--title", title, "--body-file", bodyPath],
      "gh pr edit",
    );
  }

  return yield* recordPublication(input, {
    baseBranch,
    baseRef,
    bodyPath,
    branch,
    commitSha: headSha,
    created,
    draft: pull.draft,
    epochLabel: input.epochLabel ?? null,
    forkOwner,
    matchedCodePercent: input.matchedCodePercent ?? null,
    prNumber: pull.number,
    gameId: input.gameId ?? null,
    qaGate: input.qaGate ?? null,
    regressions: input.regressions ?? null,
    repoSlug,
    runId: input.runId,
    savePointId: input.savePointId ?? null,
    harnessId,
    ...(scopeCheck ? { scopeCheck } : {}),
    ...(holds.length > 0 ? { steeringHolds: holds.map(({ unit, symbol, reason }) => ({ unit, symbol, reason })) } : {}),
    status: created ? "created" : "updated",
    title,
    url: pull.url,
  });
  });

export async function publishHarnessDraftPr(
  input: HarnessDraftPrPublishInput,
  deps: HarnessDraftPrPublishDeps = {},
): Promise<HarnessDraftPrPublishResult> {
  return runPromise(publishHarnessDraftPrEffect(input, deps));
}

/** Publishes the draft PR; any failure is recorded and returned as a `failed` result. */
export const publishHarnessDraftPrEffect = (
  input: HarnessDraftPrPublishInput,
  deps: HarnessDraftPrPublishDeps = {},
): Effect.Effect<HarnessDraftPrPublishResult, Rejected> => {
  const fullDeps = { ...deps, runCommand: deps.runCommand ?? defaultRunCommand };
  return tryCatch(publishHarnessDraftPrInner(input, fullDeps), (error) => {
    const baseRef = input.baseRef?.trim() || "origin/master";
    const result: HarnessDraftPrPublishResult = {
      baseBranch: normalizeBaseBranch(baseRef),
      baseRef,
      commitSha: input.commitSha ?? null,
      created: false,
      epochLabel: input.epochLabel ?? null,
      error: error instanceof Error ? error.message : String(error),
      matchedCodePercent: input.matchedCodePercent ?? null,
      gameId: input.gameId ?? null,
      qaGate: input.qaGate ?? null,
      regressions: input.regressions ?? null,
      runId: input.runId,
      savePointId: input.savePointId ?? null,
      status: "failed",
      title: input.title?.trim() || DEFAULT_HARNESS_DRAFT_PR_TITLE,
    };
    return recordPublication(input, result);
  });
};
