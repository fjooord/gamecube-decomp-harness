import { relative } from "node:path";
import type { CliResult } from "@server/infrastructure/shell/ui-command-runner";
import type { DispatchLeaseRevalidator } from "@server/core/harness-runtime/dispatch-guard";
import { fromPromise, fromSync, runPromise } from "@server/core/shared/run";
import { Data, Effect, Schema } from "effect"

/** Orchestrator/agent scratch written inside the target checkout; never part of the product branch. */
export const ORCHESTRATOR_SCRATCH_EXCLUDES = ["active_session", ".pi-sessions"] as const;

export const COMMIT_EXCLUDES = [
  "decomp-orchestrator",
  ".decomp-orchestrator-state",
  ...ORCHESTRATOR_SCRATCH_EXCLUDES,
] as const;

export type BoundaryGitRunner = (
  repoRoot: string,
  args: string[],
  options?: { check?: boolean; failureHint?: string },
) => Promise<CliResult>;

export const BoundaryCommitResult = Schema.Struct({
  committed: Schema.mutableKey(Schema.Boolean),
  dirtyPathsBefore: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  headRevision: Schema.mutableKey(Schema.String)
})
export type BoundaryCommitResult = typeof BoundaryCommitResult.Type

function statusPath(line: string): string {
  const path = line.slice(3).trim().replace(/^"|"$/g, "");
  const renameTarget = path.includes(" -> ") ? path.slice(path.lastIndexOf(" -> ") + 4) : path;
  return renameTarget.replace(/^"|"$/g, "");
}

function excludedPath(path: string, excludes: readonly string[]): boolean {
  return excludes.some((excluded) => path === excluded || path.startsWith(`${excluded}/`));
}

export function boundaryCommitExcludes(repoRoot: string, stateDir: string): string[] {
  const stateDirRelative = relative(repoRoot, stateDir);
  return [
    ...COMMIT_EXCLUDES,
    ...(stateDirRelative && !stateDirRelative.startsWith("..") ? [stateDirRelative] : []),
  ];
}

/** A boundary git step exited nonzero, or HEAD resolved to nothing. */
export class BoundaryCommitError extends Data.TaggedError("BoundaryCommitError")<{ readonly message: string }> {}

const checkedGit = (
  runGit: BoundaryGitRunner,
  repoRoot: string,
  args: string[],
  failureHint: string,
) => Effect.gen(function* () {
  const result = yield* fromPromise(() => runGit(repoRoot, args, { check: false, failureHint }));
  if (result.exitCode !== 0) {
    return yield* new BoundaryCommitError({
      message: `${failureHint} (${result.exitCode ?? "signal"}): ${(result.stderr || result.stdout || "no output").trim()}`,
    });
  }
  return result;
});

export const boundaryDirtyPathsEffect = (
  runGit: BoundaryGitRunner,
  repoRoot: string,
  stateDir: string,
) => Effect.gen(function* () {
  const result = yield* checkedGit(
    runGit,
    repoRoot,
    ["status", "--short", "--ignore-submodules=all"],
    "boundary git status failed",
  );
  const excludes = boundaryCommitExcludes(repoRoot, stateDir);
  return result.stdout
    .split("\n")
    .filter(Boolean)
    .map(statusPath)
    .filter((path) => !excludedPath(path, excludes));
});

export async function boundaryDirtyPaths(
  runGit: BoundaryGitRunner,
  repoRoot: string,
  stateDir: string,
): Promise<string[]> {
  return runPromise(boundaryDirtyPathsEffect(runGit, repoRoot, stateDir));
}

interface CommitBoundaryWorktreeInput {
  message: string;
  repoRoot: string;
  revalidateLease?: DispatchLeaseRevalidator;
  runGit: BoundaryGitRunner;
  stateDir: string;
}

/**
 * Creates the commit owned by a workflow boundary. Save-point capture is a
 * separate evidence-only step and must run only after this succeeds.
 */
export async function commitBoundaryWorktree(input: CommitBoundaryWorktreeInput): Promise<BoundaryCommitResult> {
  return runPromise(commitBoundaryWorktreeEffect(input));
}

export const commitBoundaryWorktreeEffect = (input: CommitBoundaryWorktreeInput) => Effect.gen(function* () {
  const revalidate = fromSync(() => input.revalidateLease?.());
  const dirtyPathsBefore = yield* boundaryDirtyPathsEffect(input.runGit, input.repoRoot, input.stateDir);
  if (dirtyPathsBefore.length > 0) {
    const excludes = boundaryCommitExcludes(input.repoRoot, input.stateDir);
    yield* revalidate;
    yield* checkedGit(
      input.runGit,
      input.repoRoot,
      ["add", "-A", "--", ".", ...excludes.map((path) => `:(exclude)${path}`)],
      "boundary git add failed",
    );
    yield* revalidate;
    yield* checkedGit(
      input.runGit,
      input.repoRoot,
      ["commit", "-m", input.message],
      "boundary git commit failed",
    );
  }
  const head = yield* checkedGit(
    input.runGit,
    input.repoRoot,
    ["rev-parse", "HEAD"],
    "boundary HEAD resolution failed",
  );
  const headRevision = head.stdout.trim();
  if (!headRevision) return yield* new BoundaryCommitError({ message: "boundary HEAD resolution returned an empty revision" });
  return { committed: dirtyPathsBefore.length > 0, dirtyPathsBefore, headRevision };
});
