import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { booleanArg, stringArg, type GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { packageRoot } from "@server/core/knowledge/paths.js";
import { gameOrdering } from "@server/core/tools/ordering.js";
import { openStateEffect } from "@server/core/orchestrator-state";
import { preparePrUnusedChecksEffect } from "@server/core/validation/edit-scope/pr-unused-checks.js";
import {
  hostEditScopeRunner,
  hostEditScopeScriptPath,
  orderingActive,
  orderingEnforced,
  prScopeSummary,
  runPrScopeCheckEffect,
  type EditScopeOrderingPolicy,
  type EditScopeRunner,
  type PrScopeSummary,
} from "@server/core/validation/edit-scope/edit-scope.js";
import { Console, Data, Effect } from "effect";
import { fromPromise, fromSync, type Rejected, runPromise } from "@server/core/shared/run";

/** pr-scope-check cannot run, or refused the range. */
export class PrScopeCheckError extends Data.TaggedError("PrScopeCheckError")<{ readonly message: string }> {}

const refuse = (message: string) => new PrScopeCheckError({ message });

/**
 * `server:job -- pr-scope-check --game G --base B [--repo R] [--head H]
 * [--unused-checks FILE | --run RUN_ID] [--script PATH] [--out FILE] [--mode shadow|enforce] [--force]`
 *
 * UNUSED evidence: `--unused-checks FILE` passes a file as is; `--run RUN_ID`
 * collects the certificates integrated on `base..head` by that run from the
 * game's state dir (`collectPrUnusedChecks`), re-validates them at the head
 * and reports stale ones as warnings.
 *
 * The publication gate as a CLI (plan v3 section 5): `edit_scope.py pr` over
 * `base...head`, readiness at the base, with PR size warnings and same-PR
 * prerequisites ("split suggested", never refusals). The mode is the game's
 * `ordering.mode`; a game with ordering off needs `--force` (runs as shadow)
 * or an explicit `--mode`. Prints one JSON object; fails (throws) when the
 * checker cannot run, or when the range is rejected in enforce mode.
 */
export interface PrScopeCheckOutput extends PrScopeSummary {
  game_id: string;
  repo: string;
  mode: "shadow" | "enforce";
  base: string;
  base_rev: string;
  head: string;
  artifact: string | null;
  /** `--run` only: the collected evidence file. */
  unused_checks: { path: string; count: number; stale: string[] } | null;
}

export interface PrScopeCheckDeps {
  runner?: EditScopeRunner;
  resolveRev?: ((repoRoot: string, ref: string) => string) | undefined;
  log?: ((line: string) => void) | undefined;
}

const gitRev = Effect.fn("gitRev")(function* (repoRoot: string, ref: string): Effect.fn.Return<string, PrScopeCheckError | Rejected> {
  const result = yield* fromSync(() => Bun.spawnSync(["git", "-C", repoRoot, "rev-parse", "--verify", `${ref}^{commit}`], { stdout: "pipe", stderr: "pipe" }));
  if (result.exitCode !== 0) return yield* refuse(`pr-scope-check cannot resolve ${ref} in ${repoRoot}: ${result.stderr.toString().trim()}`);
  return result.stdout.toString().trim();
});

const prScopePolicy = Effect.fn("prScopePolicy")(function* (
  globals: GlobalArgs,
  args: Map<string, string | true>,
  gameId: string,
): Effect.fn.Return<EditScopeOrderingPolicy, PrScopeCheckError> {
  const ordering = gameOrdering(globals.game);
  const explicit = stringArg(args, "--mode", "").trim();
  if (explicit && explicit !== "shadow" && explicit !== "enforce") return yield* refuse(`pr-scope-check --mode must be shadow or enforce, not ${explicit}`);
  const configured = ordering && orderingActive(ordering.mode) ? ordering.mode : null;
  if (!explicit && !configured && !booleanArg(args, "--force")) {
    return yield* refuse(`pr-scope-check only applies to games with ordering shadow or enforce; ${gameId} is ${ordering?.mode ?? "off"} (pass --force to run as shadow, or --mode)`);
  }
  const mode: "shadow" | "enforce" = explicit === "shadow" || explicit === "enforce" ? explicit : configured === "enforce" ? "enforce" : "shadow";
  return { mode, gatedPaths: [...(ordering?.gatedPaths ?? [])], ...(ordering?.scope ? { scope: { ...ordering.scope } } : {}) };
});

export const prScopeCheckJobEffect = Effect.fn("prScopeCheckJob")(function* (
  globals: GlobalArgs,
  args: Map<string, string | true>,
  deps: PrScopeCheckDeps = {},
): Effect.fn.Return<PrScopeCheckOutput, PrScopeCheckError | Rejected | Effect.Error<ReturnType<typeof openStateEffect>> | Effect.Error<ReturnType<typeof preparePrUnusedChecksEffect>>> {
  const gameId = globals.game?.gameId ?? globals.gameId ?? "";
  if (!gameId) return yield* refuse("pr-scope-check needs a game (--game)");
  const policy = yield* prScopePolicy(globals, args, gameId);
  const repoRoot = resolve(stringArg(args, "--repo", globals.repoRoot));
  const base = stringArg(args, "--base", "").trim();
  if (!base) return yield* refuse("pr-scope-check needs --base <ref> (the PR base the range is measured against)");
  const injected = deps.resolveRev;
  const resolveRev = (root: string, ref: string) => (injected ? fromSync(() => injected(root, ref)) : gitRev(root, ref));
  const baseRev = yield* resolveRev(repoRoot, base);
  const head = yield* resolveRev(repoRoot, stringArg(args, "--head", "HEAD").trim() || "HEAD");
  let runner = deps.runner;
  if (!runner) {
    const script = resolve(stringArg(args, "--script", hostEditScopeScriptPath(packageRoot())));
    if (!existsSync(script)) return yield* refuse(`edit_scope.py not found at ${script}`);
    // hostEditScopeRunner (core/validation/edit-scope) builds a Promise runner and has no Effect form.
    runner = yield* fromSync(() => hostEditScopeRunner(script, repoRoot, policy));
  }
  let unusedChecks = stringArg(args, "--unused-checks", "").trim();
  const runId = stringArg(args, "--run", "").trim();
  if (unusedChecks && runId) return yield* refuse("pr-scope-check takes --unused-checks FILE or --run RUN_ID, not both");
  const out = stringArg(args, "--out", "").trim();
  let collected: PrScopeCheckOutput["unused_checks"] = null;
  if (runId) {
    const prepared = yield* Effect.acquireUseRelease(
      openStateEffect(globals.stateDir),
      (store) => preparePrUnusedChecksEffect({
        store, repoRoot, base: baseRev, head, runId,
        outputPath: resolve(globals.stateDir, "pr-scope-check", gameId, `pr_unused_checks_${runId}_${head}.json`),
      }),
      (store) => Effect.sync(() => store.db.close()),
    );
    collected = prepared;
    unusedChecks = prepared.path;
  }
  const scopeRunner = runner;
  const result = yield* runPrScopeCheckEffect({
    runner: scopeRunner,
    repo: repoRoot,
    base: baseRev,
    head,
    policy,
    unusedChecksPath: unusedChecks ? resolve(unusedChecks) : null,
    artifactPath: out ? resolve(out) : null,
  });
  const output: PrScopeCheckOutput = {
    game_id: gameId,
    repo: repoRoot,
    mode: policy.mode === "enforce" ? "enforce" : "shadow",
    base,
    base_rev: baseRev,
    head,
    ...prScopeSummary(result),
    artifact: result.artifactPath ?? null,
    unused_checks: collected,
  };
  if (collected) output.warnings.push(...collected.stale);
  // The printed JSON object is the job's CLI output.
  const text = JSON.stringify(output, null, 2);
  const log = deps.log;
  if (log) yield* Effect.sync(() => log(text));
  else yield* Console.log(text);
  if (output.error) return yield* refuse(`pr-scope-check: the scope check could not run: ${output.error}`);
  if (output.verdict === "reject" && orderingEnforced(policy.mode)) {
    return yield* refuse(`pr-scope-check refused ${base}...${head.slice(0, 12)}: ${output.problem ?? "rejected"}`);
  }
  return output;
});

export function prScopeCheckJob(
  globals: GlobalArgs,
  args: Map<string, string | true>,
  deps: PrScopeCheckDeps = {},
): Promise<PrScopeCheckOutput> {
  return runPromise(prScopeCheckJobEffect(globals, args, deps));
}
