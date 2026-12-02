import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";

import { getHarnessStateEffect, type HarnessStateError } from "@server/core/harness-state/state.js";
import { resolveGameEffect } from "@server/core/game-registry/resolver.js";
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";
import { Data, Effect, Schema } from "effect"

export const ResolveKnowledgeCheckoutOptions = Schema.Struct({
  gameId: Schema.mutableKey(Schema.String),
  orchestratorRoot: Schema.mutableKey(Schema.optional(Schema.String)),
  stateDir: Schema.mutableKey(Schema.optional(Schema.String)),
  explicitCheckoutRoot: Schema.mutableKey(Schema.optional(Schema.String)),
  explicitReportPath: Schema.mutableKey(Schema.optional(Schema.String))
})
export type ResolveKnowledgeCheckoutOptions = typeof ResolveKnowledgeCheckoutOptions.Type

export const KnowledgeCheckout = Schema.Struct({
  checkoutRoot: Schema.mutableKey(Schema.String),
  reportPath: Schema.mutableKey(Schema.String),
  headRevision: Schema.mutableKey(Schema.String),
  source: Schema.mutableKey(Schema.Literals(["explicit", "harness", "configured"]))
})
export type KnowledgeCheckout = typeof KnowledgeCheckout.Type

/** The knowledge checkout is not a git worktree, or its HEAD does not resolve. */
export class KnowledgeCheckoutError extends Data.TaggedError("KnowledgeCheckoutError")<{ readonly message: string }> {}

const harnessWorktree = (stateDir: string, gameId: string): Effect.Effect<string | undefined, HarnessStateError | Rejected> => {
  const databasePath = resolve(stateDir, "orchestrator.sqlite");
  if (!existsSync(databasePath)) return Effect.succeed(undefined);
  return Effect.acquireUseRelease(
    fromSync(() => new Database(databasePath, { readonly: true, strict: true })),
    (db) => getHarnessStateEffect(db, gameId).pipe(Effect.map((harness) => {
      const candidate = harness?.source.worktree;
      return typeof candidate === "string" && candidate.trim() ? candidate : undefined;
    })),
    (db) => Effect.sync(() => db.close()),
  );
};

const shortHead = (checkoutRoot: string): Effect.Effect<string, KnowledgeCheckoutError | Rejected> => Effect.gen(function* () {
  const worktree = yield* fromSync(() => Bun.spawnSync(
    ["git", "-C", checkoutRoot, "rev-parse", "--is-inside-work-tree"],
    { stdout: "pipe", stderr: "pipe" },
  ));
  if (worktree.exitCode !== 0 || worktree.stdout.toString().trim() !== "true") {
    return yield* new KnowledgeCheckoutError({ message: `Knowledge checkout is not a git worktree: ${checkoutRoot}` });
  }
  const head = yield* fromSync(() => Bun.spawnSync(
    ["git", "-C", checkoutRoot, "rev-parse", "--short", "HEAD"],
    { stdout: "pipe", stderr: "pipe" },
  ));
  if (head.exitCode !== 0 || !head.stdout.toString().trim()) {
    return yield* new KnowledgeCheckoutError({ message: `Knowledge checkout has no resolvable HEAD: ${checkoutRoot}` });
  }
  return head.stdout.toString().trim();
});

export function resolveKnowledgeCheckout(
  options: ResolveKnowledgeCheckoutOptions,
): KnowledgeCheckout {
  return runSync(resolveKnowledgeCheckoutEffect(options));
}

export const resolveKnowledgeCheckoutEffect = (options: ResolveKnowledgeCheckoutOptions) => Effect.gen(function* () {
  const configured = yield* resolveGameEffect({ gameId: options.gameId, orchestratorRoot: options.orchestratorRoot });
  const explicit = options.explicitCheckoutRoot !== undefined
    || options.explicitReportPath !== undefined;
  const active = options.explicitCheckoutRoot === undefined
    ? yield* harnessWorktree(options.stateDir ?? configured.stateDir, options.gameId)
    : undefined;
  const checkoutRoot = resolve(
    options.explicitCheckoutRoot ?? active ?? configured.repoRoot,
  );
  const source: KnowledgeCheckout["source"] = explicit
    ? "explicit"
    : active === undefined ? "configured" : "harness";
  const configuredReportPath = configured.validation.reportPath;
  if (options.explicitReportPath === undefined && configuredReportPath === undefined) {
    return yield* new KnowledgeCheckoutError({ message: `Game ${options.gameId} has no validation report path` });
  }
  const checkout: KnowledgeCheckout = {
    checkoutRoot,
    reportPath: options.explicitReportPath === undefined
      ? resolve(checkoutRoot, configuredReportPath ?? "")
      : resolve(options.explicitReportPath),
    headRevision: yield* shortHead(checkoutRoot),
    source,
  };
  return checkout;
});
