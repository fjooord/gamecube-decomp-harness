import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import type { SyncMergePolicy } from "@server/core/game-registry/runtime-options.js";
import type { GameSyncMergePolicy } from "@server/core/game-registry/resolver.js";
import {
  applyCertifiedMergePolicyEffect,
  NO_SYNC_CERTIFICATION,
  type SyncCertificationLookup,
} from "@server/core/harness-runtime/phases/running/epochs/certified-merge.js";
import { runCommandEffect } from "@server/infrastructure/shell/run-command.js";
import {
  applyScoreMergePolicyEffect,
  policyContestedPaths,
  type PolicyMergeFileLog,
  type PolicyMergeGitRunner,
  type PolicyMergeReports,
} from "../running/epochs/policy-merge.js";
import { fromPromise, fromSync, type Rejected, runPromise, runSync } from "@server/core/shared/run";
import { Data, Effect, Schema } from "effect"

export const SyncGitResult = Schema.Struct({
  exitCode: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  stdout: Schema.mutableKey(Schema.String),
  stderr: Schema.mutableKey(Schema.String)
})
export type SyncGitResult = typeof SyncGitResult.Type

export type SyncGitRunner = (
  cwd: string,
  args: string[],
  options?: { check?: boolean; failureHint?: string },
) => Promise<SyncGitResult>;

export const SyncStagingPaths = Schema.Struct({
  root: Schema.mutableKey(Schema.String),
  harnessWorktree: Schema.mutableKey(Schema.String)
})
export type SyncStagingPaths = typeof SyncStagingPaths.Type

export const SyncWorktreeInspection = Schema.Struct({
  exists: Schema.mutableKey(Schema.Boolean),
  head: Schema.mutableKey(Schema.NullOr(Schema.String)),
  path: Schema.mutableKey(Schema.String),
  mergeInProgress: Schema.mutableKey(Schema.Boolean),
  status: Schema.mutableKey(Schema.String),
  conflictingPaths: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))
})
export type SyncWorktreeInspection = typeof SyncWorktreeInspection.Type

export const RecursiveRepositoryState = Schema.Struct({
  path: Schema.mutableKey(Schema.String),
  head: Schema.mutableKey(Schema.String),
  expected_head: Schema.mutableKey(Schema.String),
  head_ref: Schema.mutableKey(Schema.NullOr(Schema.String)),
  local_status: Schema.mutableKey(Schema.String)
})
export type RecursiveRepositoryState = typeof RecursiveRepositoryState.Type

export const RecursiveWorktreeState = Schema.Struct({
  schema_version: Schema.mutableKey(Schema.Literal(1)),
  root_head: Schema.mutableKey(Schema.String),
  recursive_status: Schema.mutableKey(Schema.String),
  repositories: Schema.mutableKey(Schema.mutable(Schema.Array(RecursiveRepositoryState)))
})
export type RecursiveWorktreeState = typeof RecursiveWorktreeState.Type

// SyncMergeResult stays a TypeScript type: it uses the imported type PolicyMergeFileLog.
export interface SyncMergeResult {
  status: "clean" | "auto_resolved" | "needs_operator";
  head: string;
  minorConflictsResolved: number;
  autoResolvedPaths: string[];
  conflictingPaths: string[];
  policyMergeFiles: PolicyMergeFileLog[];
}

/** A sync git step failed, or a staged worktree is not in the state the step requires. */
export class SyncGitError extends Data.TaggedError("SyncGitError")<{ readonly message: string }> {}

const gitError = (message: string) => new SyncGitError({ message });

/** One git command through the shell runner; `check` (default on) fails a nonzero exit. */
export const syncGitEffect = (cwd: string, args: string[], options: { check?: boolean; failureHint?: string } = {}) => Effect.gen(function* () {
  const result = yield* runCommandEffect(cwd, ["git", ...args]);
  if (options.check !== false && result.exitCode !== 0) {
    const hint = options.failureHint ?? `git ${args.join(" ")} failed`;
    return yield* gitError(`${hint} (${String(result.exitCode)}): ${outputTail(result.stderr || result.stdout || "no output")}`);
  }
  const outcome: SyncGitResult = { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  return outcome;
});

// A SyncGitRunner is a Promise callback that tests replace; the default runs the Effect form.
export const defaultSyncGitRunner: SyncGitRunner = (cwd, args, options = {}) => runPromise(syncGitEffect(cwd, args, options));

function outputTail(value: string, limit = 2000): string {
  return value.length <= limit ? value : `...${value.slice(-limit)}`;
}

const safeSyncId = (syncId: string) =>
  /^[A-Za-z0-9._-]+$/.test(syncId)
    ? Effect.succeed(syncId)
    : Effect.fail(gitError(`Sync id is not safe for a staging path: ${syncId}`));

function isWithin(root: string, candidate: string): boolean {
  const child = relative(resolve(root), resolve(candidate));
  return child !== "" && !child.startsWith("..") && !child.startsWith("/");
}

const run = (runner: SyncGitRunner, cwd: string, args: string[], options?: { check?: boolean; failureHint?: string }) =>
  fromPromise(() => runner(cwd, args, options));

const checkedGit = (
  runner: SyncGitRunner,
  cwd: string,
  args: string[],
  failureHint: string,
) => Effect.gen(function* () {
  const result = yield* run(runner, cwd, args, { failureHint });
  if (result.exitCode !== 0) {
    return yield* gitError(`${failureHint} (${String(result.exitCode)}): ${outputTail(result.stderr || result.stdout || "no output")}`);
  }
  return result;
});

export function syncStagingPaths(stateDir: string, syncId: string): SyncStagingPaths {
  return runSync(syncStagingPathsEffect(stateDir, syncId));
}

export const syncStagingPathsEffect = (stateDir: string, syncId: string) => Effect.gen(function* () {
  const id = yield* safeSyncId(syncId);
  const grouped = basename(stateDir) === "state" && basename(dirname(stateDir)) === "runtime";
  const root = grouped ? resolve(stateDir, "../../workspace/staging", id) : resolve(stateDir, "staging", id);
  const paths: SyncStagingPaths = { root, harnessWorktree: resolve(root, "harness") };
  return paths;
});

export function syncPrStagingWorktreePath(stateDir: string, syncId: string, branch: string): string {
  return runSync(syncPrStagingWorktreePathEffect(stateDir, syncId, branch));
}

export const syncPrStagingWorktreePathEffect = (stateDir: string, syncId: string, branch: string) => Effect.gen(function* () {
  const slug = branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 72) || "series";
  const suffix = createHash("sha256").update(branch).digest("hex").slice(0, 10);
  return resolve((yield* syncStagingPathsEffect(stateDir, syncId)).root, "pr_series", `${slug}-${suffix}`);
});

interface CreateDetachedSyncWorktreeInput {
  repoRoot: string;
  worktreePath: string;
  head: string;
  runGit?: SyncGitRunner | undefined;
  revalidateLease: () => void;
}

export async function createDetachedSyncWorktree(input: CreateDetachedSyncWorktreeInput): Promise<SyncWorktreeInspection> {
  return runPromise(createDetachedSyncWorktreeEffect(input));
}

export const createDetachedSyncWorktreeEffect = (input: CreateDetachedSyncWorktreeInput) => Effect.gen(function* () {
  const runner = input.runGit ?? defaultSyncGitRunner;
  if (existsSync(input.worktreePath)) {
    return yield* gitError(`Sync staging path already exists: ${input.worktreePath}`);
  }
  yield* fromSync(() => mkdirSync(dirname(input.worktreePath), { recursive: true }));
  yield* fromSync(input.revalidateLease);
  yield* run(runner, input.repoRoot, ["worktree", "prune"], { check: false });
  yield* fromSync(input.revalidateLease);
  yield* checkedGit(
    runner,
    input.repoRoot,
    ["worktree", "add", "--detach", input.worktreePath, input.head],
    `Unable to create sync staging worktree at ${input.worktreePath}`,
  );
  return yield* inspectSyncWorktreeEffect({ worktreePath: input.worktreePath, runGit: runner });
});

const gitPathExists = (runner: SyncGitRunner, worktreePath: string, name: string) => Effect.gen(function* () {
  const result = yield* run(runner, worktreePath, ["rev-parse", "--git-path", name], { check: false });
  if (result.exitCode !== 0) return false;
  const path = result.stdout.trim();
  return Boolean(path) && existsSync(resolve(worktreePath, path));
});

const unmergedPaths = (runner: SyncGitRunner, worktreePath: string) => Effect.gen(function* () {
  const result = yield* run(runner, worktreePath, ["diff", "--name-only", "--diff-filter=U"], { check: false });
  if (result.exitCode !== 0) {
    return yield* gitError(`Unable to inspect sync conflicts: ${outputTail(result.stderr || result.stdout)}`);
  }
  return [...new Set(result.stdout.split(/\r?\n/).map((path) => path.trim()).filter(Boolean))].sort();
});

const parseGitlinks = (output: string) => Effect.gen(function* () {
  const links: Array<{ path: string; head: string }> = [];
  for (const entry of output.split("\0")) {
    if (!entry) continue;
    const match = /^(160000) ([0-9a-f]{40,64}) 0\t(.+)$/.exec(entry);
    if (!match) continue;
    const path = match[3] ?? "";
    if (!path || path === "." || path === ".." || path.startsWith("/") || path.split("/").includes("..")) {
      return yield* gitError(`Unsafe submodule path in git index: ${path}`);
    }
    links.push({ path, head: match[2] ?? "" });
  }
  return links.sort((left, right) => left.path.localeCompare(right.path));
});

interface CaptureRepositoryStateInput {
  runner: SyncGitRunner;
  repositoryPath: string;
  relativePath: string;
  expectedHead: string;
  seen: Set<string>;
  records: RecursiveRepositoryState[];
}

const captureRepositoryState = (input: CaptureRepositoryStateInput): Effect.Effect<void, SyncGitError | Rejected> => Effect.gen(function* () {
  if (input.seen.has(input.relativePath)) {
    return yield* gitError(`Duplicate recursive repository path: ${input.relativePath || "."}`);
  }
  input.seen.add(input.relativePath);
  if (!existsSync(resolve(input.repositoryPath, ".git"))) {
    return yield* gitError(`Required submodule is not initialized: ${input.relativePath || "."}`);
  }
  const [head, headRef, status, links] = yield* Effect.all([
    checkedGit(input.runner, input.repositoryPath, ["rev-parse", "--verify", "HEAD"], `Unable to read ${input.relativePath || "root"} HEAD`),
    run(input.runner, input.repositoryPath, ["symbolic-ref", "-q", "HEAD"], { check: false }),
    checkedGit(
      input.runner,
      input.repositoryPath,
      ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=all"],
      `Unable to inspect ${input.relativePath || "root"} status`,
    ),
    checkedGit(
      input.runner,
      input.repositoryPath,
      ["ls-files", "--stage", "-z"],
      `Unable to inspect ${input.relativePath || "root"} gitlinks`,
    ),
  ], { concurrency: "unbounded" });
  const resolvedHead = head.stdout.trim();
  input.records.push({
    path: input.relativePath,
    head: resolvedHead,
    expected_head: input.expectedHead,
    head_ref: headRef.exitCode === 0 ? headRef.stdout.trim() || null : null,
    local_status: status.stdout,
  });
  for (const link of yield* parseGitlinks(links.stdout)) {
    const childRelative = input.relativePath ? `${input.relativePath}/${link.path}` : link.path;
    yield* captureRepositoryState({
      ...input,
      repositoryPath: resolve(input.repositoryPath, link.path),
      relativePath: childRelative,
      expectedHead: link.head,
    });
  }
});

interface SyncWorktreeInput {
  worktreePath: string;
  runGit?: SyncGitRunner | undefined;
}

/** Captures root and initialized recursive submodules, including gitlink/checkout agreement. */
export async function captureRecursiveWorktreeState(input: SyncWorktreeInput): Promise<RecursiveWorktreeState> {
  return runPromise(captureRecursiveWorktreeStateEffect(input));
}

export const captureRecursiveWorktreeStateEffect = (input: SyncWorktreeInput) => Effect.gen(function* () {
  const runner = input.runGit ?? defaultSyncGitRunner;
  const inspection = yield* inspectSyncWorktreeEffect(input);
  if (!inspection.exists || !inspection.head) return yield* gitError(`Worktree is missing: ${input.worktreePath}`);
  if (inspection.mergeInProgress || inspection.conflictingPaths.length > 0) {
    return yield* gitError(`Worktree has an in-progress operation: ${input.worktreePath}`);
  }
  const recursiveStatus = yield* checkedGit(
    runner,
    input.worktreePath,
    ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=none"],
    `Unable to inspect recursive worktree status at ${input.worktreePath}`,
  );
  const records: RecursiveRepositoryState[] = [];
  yield* captureRepositoryState({
    runner,
    repositoryPath: input.worktreePath,
    relativePath: "",
    expectedHead: inspection.head,
    seen: new Set(),
    records,
  });
  const state: RecursiveWorktreeState = {
    schema_version: 1,
    root_head: inspection.head,
    recursive_status: recursiveStatus.stdout,
    repositories: records.sort((left, right) => left.path.localeCompare(right.path)),
  };
  return state;
});

export function assertRecursiveWorktreeClean(state: RecursiveWorktreeState, label: string): void {
  runSync(assertRecursiveWorktreeCleanEffect(state, label));
}

export const assertRecursiveWorktreeCleanEffect = (state: RecursiveWorktreeState, label: string) => Effect.gen(function* () {
  if (state.recursive_status) return yield* gitError(`${label} has recursive worktree changes`);
  for (const repository of state.repositories) {
    if (repository.local_status) return yield* gitError(`${label} has local changes in ${repository.path || "."}`);
    if (repository.head !== repository.expected_head) {
      return yield* gitError(
        `${label} submodule ${repository.path || "."} is at ${repository.head}, expected ${repository.expected_head}`,
      );
    }
  }
});

function comparableRecursiveState(state: RecursiveWorktreeState): unknown {
  return {
    schema_version: state.schema_version,
    root_head: state.root_head,
    recursive_status: state.recursive_status,
    repositories: state.repositories.map(({ path, head, expected_head, local_status }) => ({
      path,
      head,
      expected_head,
      local_status,
    })),
  };
}

export function recursiveWorktreeStatesEqual(left: RecursiveWorktreeState, right: RecursiveWorktreeState): boolean {
  return JSON.stringify(comparableRecursiveState(left)) === JSON.stringify(comparableRecursiveState(right));
}

export function recursiveSubmodulePointers(state: RecursiveWorktreeState): Array<{
  path: string;
  gitlink_head: string;
  checked_out_head: string;
}> {
  return state.repositories
    .filter((repository) => repository.path)
    .map((repository) => ({
      path: repository.path,
      gitlink_head: repository.expected_head,
      checked_out_head: repository.head,
    }));
}

export async function initializeSyncWorktreeSubmodules(input: SyncWorktreeInput): Promise<void> {
  return runPromise(initializeSyncWorktreeSubmodulesEffect(input));
}

export const initializeSyncWorktreeSubmodulesEffect = (input: SyncWorktreeInput) => Effect.gen(function* () {
  const runner = input.runGit ?? defaultSyncGitRunner;
  yield* checkedGit(
    runner,
    input.worktreePath,
    ["submodule", "update", "--init", "--recursive", "--checkout"],
    `Unable to initialize sync staging submodules at ${input.worktreePath}`,
  );
});

export async function inspectSyncWorktree(input: SyncWorktreeInput): Promise<SyncWorktreeInspection> {
  return runPromise(inspectSyncWorktreeEffect(input));
}

export const inspectSyncWorktreeEffect = (input: SyncWorktreeInput) => Effect.gen(function* () {
  const runner = input.runGit ?? defaultSyncGitRunner;
  if (!existsSync(resolve(input.worktreePath, ".git"))) {
    const missing: SyncWorktreeInspection = {
      exists: false,
      head: null,
      path: input.worktreePath,
      mergeInProgress: false,
      status: "",
      conflictingPaths: [],
    };
    return missing;
  }
  const [head, status, conflicts, mergeHead] = yield* Effect.all([
    run(runner, input.worktreePath, ["rev-parse", "--verify", "HEAD"], { check: false }),
    run(runner, input.worktreePath, ["status", "--porcelain=v1", "--untracked-files=all"], { check: false }),
    unmergedPaths(runner, input.worktreePath),
    gitPathExists(runner, input.worktreePath, "MERGE_HEAD"),
  ], { concurrency: "unbounded" });
  if (head.exitCode !== 0 || status.exitCode !== 0) {
    return yield* gitError(`Unable to inspect sync worktree ${input.worktreePath}: ${outputTail(head.stderr || status.stderr)}`);
  }
  const inspection: SyncWorktreeInspection = {
    exists: true,
    head: head.stdout.trim(),
    path: input.worktreePath,
    mergeInProgress: mergeHead,
    status: status.stdout,
    conflictingPaths: conflicts,
  };
  return inspection;
});

function listedWorktreePaths(output: string): string[] {
  return output
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim())
    .filter(Boolean);
}

interface DiscardSyncStagingInput {
  repoRoot: string;
  stateDir: string;
  syncId: string;
  runGit?: SyncGitRunner | undefined;
  revalidateLease: () => void;
}

export async function discardSyncStaging(input: DiscardSyncStagingInput): Promise<{ discarded: boolean; workspaceId: string }> {
  return runPromise(discardSyncStagingEffect(input));
}

export const discardSyncStagingEffect = (input: DiscardSyncStagingInput) => Effect.gen(function* () {
  const runner = input.runGit ?? defaultSyncGitRunner;
  const paths = yield* syncStagingPathsEffect(input.stateDir, input.syncId);
  yield* fromSync(input.revalidateLease);
  const list = yield* run(runner, input.repoRoot, ["worktree", "list", "--porcelain"], { check: false });
  if (list.exitCode !== 0) {
    return yield* gitError(`Unable to list worktrees before sync discard: ${outputTail(list.stderr || list.stdout)}`);
  }
  const registered = listedWorktreePaths(list.stdout)
    .filter((path) => isWithin(paths.root, path))
    .sort((left, right) => right.length - left.length);
  for (const path of registered) {
    yield* fromSync(input.revalidateLease);
    yield* checkedGit(runner, input.repoRoot, ["worktree", "remove", "--force", path], `Unable to discard sync worktree ${path}`);
  }
  const discarded = existsSync(paths.root) || registered.length > 0;
  if (existsSync(paths.root)) yield* fromSync(() => rmSync(paths.root, { recursive: true, force: true }));
  yield* fromSync(input.revalidateLease);
  yield* run(runner, input.repoRoot, ["worktree", "prune"], { check: false });
  return { discarded, workspaceId: input.syncId };
});

interface AbortAndRemoveSyncWorktreeInput {
  repoRoot: string;
  worktreePath: string;
  runGit?: SyncGitRunner | undefined;
}

/** Aborts any in-progress merge and removes one staged worktree.
 *
 * Used when a staged PR-series workspace becomes moot (its series merged or
 * closed upstream while the sync was blocked). Mirrors discardSyncStaging's
 * cleanup — `git worktree remove --force` from the repo root with an rm -rf
 * fallback plus a prune — but scoped to a single workspace and tolerant of a
 * workspace that is not mid-merge or already gone. */
export async function abortAndRemoveSyncWorktree(input: AbortAndRemoveSyncWorktreeInput): Promise<void> {
  return runPromise(abortAndRemoveSyncWorktreeEffect(input));
}

export const abortAndRemoveSyncWorktreeEffect = (input: AbortAndRemoveSyncWorktreeInput) => Effect.gen(function* () {
  const runner = input.runGit ?? defaultSyncGitRunner;
  if (existsSync(resolve(input.worktreePath, ".git"))) {
    yield* run(runner, input.worktreePath, ["merge", "--abort"], { check: false });
  }
  const removed = yield* run(
    runner,
    input.repoRoot,
    ["worktree", "remove", "--force", input.worktreePath],
    { check: false },
  );
  if (removed.exitCode !== 0 && existsSync(input.worktreePath)) {
    yield* fromSync(() => rmSync(input.worktreePath, { recursive: true, force: true }));
  }
  yield* run(runner, input.repoRoot, ["worktree", "prune"], { check: false });
});

function normalizedMechanicalText(value: string): string {
  return value.replace(/\s+/g, "");
}

export function resolveTrivialConflictMarkers(content: string): { content: string; resolved: number } | null {
  const lines = content.split(/(?<=\n)/);
  const output: string[] = [];
  let resolved = 0;
  for (let index = 0; index < lines.length;) {
    const line = lines[index] ?? "";
    if (!line.startsWith("<<<<<<< ")) {
      output.push(line);
      index += 1;
      continue;
    }
    const divider = lines.findIndex((candidateLine, candidate) => candidate > index && candidateLine.startsWith("======="));
    const end = lines.findIndex((candidateLine, candidate) => candidate > divider && candidateLine.startsWith(">>>>>>> "));
    if (divider < 0 || end < 0) return null;
    const current = lines.slice(index + 1, divider).join("");
    const incoming = lines.slice(divider + 1, end).join("");
    if (normalizedMechanicalText(current) !== normalizedMechanicalText(incoming)) return null;
    // Either side is equivalent after whitespace normalization. Keep incoming
    // so the mechanical resolution agrees with the upstream merge direction.
    output.push(incoming);
    resolved += 1;
    index = end + 1;
  }
  return resolved > 0 ? { content: output.join(""), resolved } : null;
}

export function hasConflictMarkers(content: string): boolean {
  return /^(?:<<<<<<< |=======\s*$|>>>>>>> )/m.test(content);
}

const tryResolveMechanicalConflicts = (
  runner: SyncGitRunner,
  worktreePath: string,
  paths: string[],
) => Effect.gen(function* () {
  const resolvedPaths: string[] = [];
  for (const path of paths) {
    const absolutePath = resolve(worktreePath, path);
    if (!existsSync(absolutePath)) continue;
    const resolved = resolveTrivialConflictMarkers(yield* fromSync(() => readFileSync(absolutePath, "utf8")));
    if (!resolved) continue;
    yield* fromSync(() => writeFileSync(absolutePath, resolved.content, "utf8"));
    yield* checkedGit(runner, worktreePath, ["add", "--", path], `Unable to stage mechanical sync resolution for ${path}`);
    resolvedPaths.push(path);
  }
  return resolvedPaths;
});

function policyGitRunner(runner: SyncGitRunner): PolicyMergeGitRunner {
  return (worktreePath, args) => runner(worktreePath, args, { check: false });
}

const changedPaths = (
  runner: SyncGitRunner,
  worktreePath: string,
  fromRevision: string,
  toRevision: string,
) => Effect.gen(function* () {
  const changed = yield* checkedGit(
    runner,
    worktreePath,
    ["diff", "--name-only", "-z", fromRevision, toRevision],
    `Unable to inspect sync merge changes from ${fromRevision} to ${toRevision}`,
  );
  return [...new Set(changed.stdout.split("\0").filter(Boolean))].sort();
});

const syncHead = (runner: SyncGitRunner, worktreePath: string) => Effect.gen(function* () {
  return (yield* checkedGit(
    runner,
    worktreePath,
    ["rev-parse", "--verify", "HEAD"],
    "Unable to resolve staged sync HEAD",
  )).stdout.trim();
});

const DEFAULT_POLICY_INPUTS: PolicyMergeReports = {
  ours: {},
  upstream: {},
  scoreMode: "upstream-diff-fallback",
  upstreamReportFallbackReason: "operator sync policy reports unavailable",
};

interface MergeSyncWorktreeInput {
  worktreePath: string;
  newBase: string;
  mergePolicy?: SyncMergePolicy | undefined;
  policyInputs?: PolicyMergeReports | undefined;
  /** The game's conflict rule under the score policy (`matching.syncMergePolicy`, active steering gate only). */
  conflictRule?: GameSyncMergePolicy | undefined;
  /** Certification of our functions at the pre-merge head (certified rule); unset certifies nothing. */
  certification?: SyncCertificationLookup | undefined;
  runGit?: SyncGitRunner | undefined;
  revalidateLease: () => void;
}

export async function mergeSyncWorktree(input: MergeSyncWorktreeInput): Promise<SyncMergeResult> {
  return runPromise(mergeSyncWorktreeEffect(input));
}

export const mergeSyncWorktreeEffect = (input: MergeSyncWorktreeInput) => Effect.gen(function* () {
  const runner = input.runGit ?? defaultSyncGitRunner;
  const mergePolicy = input.mergePolicy ?? "score";
  const oursRevision = yield* syncHead(runner, input.worktreePath);
  const baseRevision = (yield* checkedGit(
    runner,
    input.worktreePath,
    ["merge-base", oursRevision, input.newBase],
    `Unable to identify the sync merge base for ${input.newBase}`,
  )).stdout.trim();
  const [upstreamChangedFiles, locallyChangedFiles] = yield* Effect.all([
    changedPaths(runner, input.worktreePath, baseRevision, input.newBase),
    changedPaths(runner, input.worktreePath, baseRevision, oursRevision),
  ], { concurrency: "unbounded" });
  yield* fromSync(input.revalidateLease);
  const mergeArgs = [
    "merge",
    "--no-ff",
    "--no-edit",
    "--no-commit",
    ...(mergePolicy === "theirs" ? ["-X", "theirs"] : []),
    input.newBase,
  ];
  const started = yield* run(runner, input.worktreePath, mergeArgs, { check: false });
  const mergeInProgress = yield* gitPathExists(runner, input.worktreePath, "MERGE_HEAD");
  if (!mergeInProgress) {
    if (started.exitCode !== 0) {
      return yield* gitError(`Staged merge failed without MERGE_HEAD: ${outputTail(started.stderr || started.stdout || "no output")}`);
    }
    const clean: SyncMergeResult = {
      status: "clean",
      head: yield* syncHead(runner, input.worktreePath),
      minorConflictsResolved: 0,
      autoResolvedPaths: [],
      conflictingPaths: [],
      policyMergeFiles: [],
    };
    return clean;
  }

  const resolveMerge = Effect.gen(function* () {
    const initialConflicts = yield* unmergedPaths(runner, input.worktreePath);
    const autoResolvedPaths = yield* tryResolveMechanicalConflicts(runner, input.worktreePath, initialConflicts);
    const minorConflictsResolved = autoResolvedPaths.length;
    let policyMergeFiles: PolicyMergeFileLog[] = [];

    if (mergePolicy === "score" && policyContestedPaths({ upstreamChangedFiles, locallyChangedFiles }).length > 0) {
      const policyInput = {
        worktreePath: input.worktreePath,
        baseRevision,
        oursRevision,
        upstreamRevision: input.newBase,
        upstreamChangedFiles,
        locallyChangedFiles,
        reports: input.policyInputs ?? DEFAULT_POLICY_INPUTS,
        runGit: policyGitRunner(runner),
      };
      // The certified rule leaves a file it cannot resolve unmerged, with its certification, for the operator.
      const applied = input.conflictRule === "certified"
        ? yield* applyCertifiedMergePolicyEffect({ ...policyInput, certification: input.certification ?? NO_SYNC_CERTIFICATION, unresolvable: "leave_unmerged" })
        : yield* applyScoreMergePolicyEffect(policyInput);
      policyMergeFiles = applied.files;
      if (applied.rewrittenPaths.length > 0) {
        yield* checkedGit(
          runner,
          input.worktreePath,
          ["add", "--", ...applied.rewrittenPaths],
          "Unable to stage score-policy sync merge results",
        );
      }
    }

    const conflictingPaths = yield* unmergedPaths(runner, input.worktreePath);
    if (conflictingPaths.length > 0) {
      const needsOperator: SyncMergeResult = {
        status: "needs_operator",
        head: yield* syncHead(runner, input.worktreePath),
        minorConflictsResolved,
        autoResolvedPaths,
        conflictingPaths,
        policyMergeFiles,
      };
      return needsOperator;
    }
    yield* fromSync(input.revalidateLease);
    yield* checkedGit(runner, input.worktreePath, ["commit", "--no-edit"], "Unable to commit staged sync merge");
    const merged: SyncMergeResult = {
      status: started.exitCode === 0 && minorConflictsResolved === 0 ? "clean" : "auto_resolved",
      head: yield* syncHead(runner, input.worktreePath),
      minorConflictsResolved,
      autoResolvedPaths,
      conflictingPaths: [],
      policyMergeFiles,
    };
    return merged;
  });
  // Any failure while resolving aborts the merge, then surfaces unchanged (a failed abort replaces it, as before).
  return yield* resolveMerge.pipe(Effect.catchCause((cause) =>
    run(runner, input.worktreePath, ["merge", "--abort"], { check: false }).pipe(Effect.andThen(Effect.failCause(cause))),
  ));
});

interface ContinueSyncMergeInput {
  worktreePath: string;
  expectedConflictPaths: string[];
  runGit?: SyncGitRunner | undefined;
  revalidateLease: () => void;
}

export async function continueSyncMergeAfterOperator(input: ContinueSyncMergeInput): Promise<SyncMergeResult> {
  return runPromise(continueSyncMergeAfterOperatorEffect(input));
}

export const continueSyncMergeAfterOperatorEffect = (input: ContinueSyncMergeInput) => Effect.gen(function* () {
  const runner = input.runGit ?? defaultSyncGitRunner;
  const inspection = yield* inspectSyncWorktreeEffect({ worktreePath: input.worktreePath, runGit: runner });
  if (!inspection.mergeInProgress) return yield* gitError(`No merge is in progress at ${input.worktreePath}`);
  for (const path of input.expectedConflictPaths) {
    const absolutePath = resolve(input.worktreePath, path);
    if (existsSync(absolutePath) && hasConflictMarkers(yield* fromSync(() => readFileSync(absolutePath, "utf8")))) {
      return yield* gitError(`Conflict markers remain in ${path}`);
    }
  }
  yield* fromSync(input.revalidateLease);
  yield* checkedGit(
    runner,
    input.worktreePath,
    ["add", "-A", "--", ...input.expectedConflictPaths],
    "Unable to stage the operator's sync conflict resolution",
  );
  const remaining = yield* unmergedPaths(runner, input.worktreePath);
  if (remaining.length > 0) {
    return yield* gitError(`Operator resolution is incomplete; unmerged paths remain: ${remaining.join(", ")}`);
  }
  yield* fromSync(input.revalidateLease);
  yield* checkedGit(runner, input.worktreePath, ["commit", "--no-edit"], "Unable to commit the operator's sync merge resolution");
  const result: SyncMergeResult = {
    status: "clean",
    head: yield* syncHead(runner, input.worktreePath),
    minorConflictsResolved: 0,
    autoResolvedPaths: [],
    conflictingPaths: [],
    policyMergeFiles: [],
  };
  return result;
});
