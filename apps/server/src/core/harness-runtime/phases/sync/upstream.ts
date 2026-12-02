import { uiLog } from "@server/infrastructure/logging/ui-log";
import type { DispatchLeaseRevalidator } from "@server/core/harness-runtime/dispatch-guard";
import { fromPromise, fromSync, runPromise } from "@server/core/shared/run";
import { Effect, Schema } from "effect"
const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type
type GitDiscoveryDeps = { runGit: (cwd: string, args: string[], options?: {check?: boolean; failureHint?: string}) => Promise<{exitCode: number | null; stdout: string; stderr: string}> };
const GitDiscoveryPaths = Schema.Struct({
  // Undefined is a real value: a game without a configured baseRef uses origin/master.
  game: Schema.mutableKey(Schema.NullOr(Schema.Struct({ baseRef: Schema.mutableKey(Schema.optional(Schema.String)) }))),
  repoRoot: Schema.mutableKey(Schema.String)
})
type GitDiscoveryPaths = typeof GitDiscoveryPaths.Type
const GitSyncResult = Schema.Struct({
  afterRef: Schema.mutableKey(Schema.String),
  baseRef: Schema.mutableKey(Schema.String),
  beforeRef: Schema.mutableKey(Schema.String),
  branch: Schema.mutableKey(Schema.String),
  mergedPrs: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Number))),
  steps: Schema.mutableKey(Schema.mutable(Schema.Array(JsonObject)))
})
type GitSyncResult = typeof GitSyncResult.Type
const outputTail = (value: string, limit: number) => value.slice(-limit);
export const DiscoverUpstreamChangesOptions = Schema.Struct({
  /** Use the sync intake boundary even when the remote-tracking ref was fetched earlier. */
  upstreamFrom: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type DiscoverUpstreamChangesOptions = typeof DiscoverUpstreamChangesOptions.Type

export function parseBaseRef(baseRef: string): { branch: string; remote: string } {
  const slash = baseRef.indexOf("/");
  if (slash <= 0 || slash === baseRef.length - 1) return { remote: "origin", branch: "master" };
  return { remote: baseRef.slice(0, slash), branch: baseRef.slice(slash + 1) };
}

export function mergedPullRequestNumbers(logText: string): number[] {
  const numbers = new Set<number>();
  for (const match of logText.matchAll(/^Merge (?:pull request|PR) #(\d+)/gim)) {
    numbers.add(Number(match[1]));
  }
  // Squash-and-merge commits (doldecomp/melee's merge style) reference the PR
  // as a trailing "(#NNNN)" in the subject line instead of a merge commit.
  for (const match of logText.matchAll(/\(#(\d+)\)\s*$/gm)) {
    numbers.add(Number(match[1]));
  }
  return [...numbers].filter(Number.isFinite).sort((a, b) => a - b);
}

/** `parseBaseRef` as an Effect (pure; it never fails). */
export const parseBaseRefEffect = (baseRef: string) => Effect.sync(() => parseBaseRef(baseRef));

/** `mergedPullRequestNumbers` as an Effect (pure; it never fails). */
export const mergedPullRequestNumbersEffect = (logText: string) => Effect.sync(() => mergedPullRequestNumbers(logText));

/**
 * Fetches the configured upstream and identifies its complete change set.
 *
 * Discovery does not alter the harness checkout.
 */
export async function fetchUpstreamAndFindMergedPrs(
  deps: GitDiscoveryDeps,
  paths: GitDiscoveryPaths,
  revalidateLease?: DispatchLeaseRevalidator,
  options: DiscoverUpstreamChangesOptions = {},
): Promise<GitSyncResult> {
  return runPromise(fetchUpstreamAndFindMergedPrsEffect(deps, paths, revalidateLease, options));
}

export const fetchUpstreamAndFindMergedPrsEffect = (
  deps: GitDiscoveryDeps,
  paths: GitDiscoveryPaths,
  revalidateLease?: DispatchLeaseRevalidator,
  options: DiscoverUpstreamChangesOptions = {},
) => Effect.gen(function* () {
  const git = (args: string[], gitOptions: { check?: boolean; failureHint?: string }) =>
    fromPromise(() => deps.runGit(paths.repoRoot, args, gitOptions));
  const log = (message: string) => Effect.sync(() => uiLog("ui", message));
  const baseRef = paths.game?.baseRef ?? "origin/master";
  const { remote } = parseBaseRef(baseRef);
  const before = options.upstreamFrom
    ? { exitCode: 0, stdout: `${options.upstreamFrom}\n`, stderr: "" }
    : yield* git(["rev-parse", "--verify", baseRef], { check: false });
  const beforeRef = before.exitCode === 0 ? before.stdout.trim() : "";
  const steps: JsonObject[] = [
    {
      name: options.upstreamFrom ? "use_intake_upstream_from" : "read_previous_base_ref",
      command: options.upstreamFrom ? undefined : ["git", "rev-parse", "--verify", baseRef],
      exitCode: before.exitCode,
      stdout: outputTail(before.stdout, 2000),
      stderr: outputTail(before.stderr, 2000),
    },
  ];

  yield* log(`git fetch ${remote} started`);
  yield* fromSync(() => revalidateLease?.());
  const fetch = yield* git(["fetch", "--prune", remote], { failureHint: `Unable to fetch ${remote}` });
  yield* log(`git fetch ${remote} complete`);
  steps.push({ name: "git_fetch", command: ["git", "fetch", "--prune", remote], exitCode: fetch.exitCode, stdout: outputTail(fetch.stdout, 2000), stderr: outputTail(fetch.stderr, 2000) });

  const after = yield* git(["rev-parse", "--verify", baseRef], { failureHint: `Unable to read ${baseRef} after sync` });
  const afterRef = after.stdout.trim();
  const branchResult = yield* git(["branch", "--show-current"], { check: false });
  const branch = branchResult.stdout.trim() || "(detached)";
  if (!beforeRef || beforeRef === afterRef) {
    const unchanged: GitSyncResult = { afterRef, baseRef, beforeRef, branch, mergedPrs: [], steps };
    return unchanged;
  }

  const range = `${beforeRef}..${afterRef}`;
  const history = yield* git(["log", "--first-parent", "--format=%s%n%b", range], { failureHint: `Unable to inspect merged PRs in ${range}` });
  const mergedPrs = mergedPullRequestNumbers(history.stdout);
  yield* log(mergedPrs.length ? `merged PRs newly landed: ${mergedPrs.map((number) => `#${number}`).join(", ")}` : "no merged PR numbers found in newly pulled commits");
  steps.push({ name: "discover_merged_prs", command: ["git", "log", "--first-parent", "--format=%s%n%b", range], exitCode: history.exitCode, stdout: outputTail(history.stdout, 4000), stderr: outputTail(history.stderr, 2000), mergedPrs });
  const changed: GitSyncResult = { afterRef, baseRef, beforeRef, branch, mergedPrs, steps };
  return changed;
});

