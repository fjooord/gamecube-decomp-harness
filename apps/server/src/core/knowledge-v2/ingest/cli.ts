import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { stringArg, type GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { gameKnowledgeRootEffect, knowledgeStorePath } from "@server/core/knowledge/paths.js";
import { resolveKnowledgeCheckoutEffect } from "../checkout.js";
import { openKnowledgeStore, openKnowledgeStoreEffect } from "../storage/store.js";
import { immediateTransaction } from "../storage/transaction.js";
import { importAttempts } from "./attempts.js";
import { importDiscord } from "./discord.js";
import { extractEntities } from "./entities.js";
import { importPrs } from "./prs.js";
import { reconcileReport } from "./reconcile.js";
import { importWiki } from "./wiki.js";
import { configuredSourcePathEffect, loadGameSourcesEffect, sourceConfigPathEffect } from "./source-config.js";
import { fromSync, runPromise } from "@server/core/shared/run";
import { Config, Console, Data, Effect, Option, Schema } from "effect"

const INGEST_LANES = ["discord", "wiki", "prs", "attempts", "reconcile", "entities", "sync", "bootstrap", "all"] as const;
type IngestLane = (typeof INGEST_LANES)[number];
// IndividualIngestLane stays a TypeScript type: it uses the generic type `Exclude<IngestLane, "sync" | "bootstrap" | "all">`.
type IndividualIngestLane = Exclude<IngestLane, "sync" | "bootstrap" | "all">;
const SYNC_LANES: readonly IndividualIngestLane[] = ["reconcile", "prs", "discord", "attempts"];
const RESET_SOURCES = ["wiki"] as const;
type ResetSource = (typeof RESET_SOURCES)[number];

// ResetResult stays a TypeScript type: it uses ResetSource, which stays a TypeScript type.
interface ResetResult {
  source: ResetSource;
  wikiSections: number;
  watermarks: number;
  indexTasks: number;
}

export const IngestPaths = Schema.Struct({
  discordRawRoot: Schema.mutableKey(Schema.String),
  discordChannelsConfigPath: Schema.mutableKey(Schema.String),
  wikiDataRoot: Schema.mutableKey(Schema.String),
  prsRoot: Schema.mutableKey(Schema.String),
  reportPath: Schema.mutableKey(Schema.String),
  checkoutRoot: Schema.mutableKey(Schema.String),
  orchestratorDbPath: Schema.mutableKey(Schema.String)
})
export type IngestPaths = typeof IngestPaths.Type

// IngestSourcePaths stays a TypeScript type: it uses the generic type `Omit<IngestPaths, "reportPath" | "checkoutRoot">`.
export type IngestSourcePaths = Omit<IngestPaths, "reportPath" | "checkoutRoot">;

export function resolveIngestPaths(knowledgeRoot: string): IngestSourcePaths {
  const gameRoot = dirname(knowledgeRoot);
  const runtimeOrchestratorDbPath = resolve(gameRoot, "runtime/state/orchestrator.sqlite");
  const legacyOrchestratorDbPath = resolve(gameRoot, "state/orchestrator.sqlite");
  return {
    discordRawRoot: resolve(knowledgeRoot, "sources/rag_search/discord_raw/data/raw"),
    discordChannelsConfigPath: resolve(knowledgeRoot, "sources/rag_search/discord_raw/config/channels.json"),
    wikiDataRoot: resolve(knowledgeRoot, "sources/rag_search/smashwiki/data"),
    prsRoot: resolve(knowledgeRoot, "sources/code_context/past_prs/data/prs"),
    orchestratorDbPath: existsSync(runtimeOrchestratorDbPath)
      ? runtimeOrchestratorDbPath
      : existsSync(legacyOrchestratorDbPath)
        ? legacyOrchestratorDbPath
        : runtimeOrchestratorDbPath,
  };
}

/** A kg2-ingest argument or source configuration is invalid, or a bootstrap input is missing. */
export class KnowledgeIngestError extends Data.TaggedError("KnowledgeIngestError")<{ readonly message: string }> {}

const ingestError = (message: string) => new KnowledgeIngestError({ message });

const isIngestLane = (value: string): value is IngestLane => (INGEST_LANES as readonly string[]).includes(value);
const isResetSource = (value: string): value is ResetSource => (RESET_SOURCES as readonly string[]).includes(value);

const parseLane = (args: Map<string, string | true>): Effect.Effect<IngestLane, KnowledgeIngestError> => {
  const lane = stringArg(args, "--lane", "sync");
  if (!isIngestLane(lane)) {
    return Effect.fail(ingestError(`--lane must be one of: ${INGEST_LANES.join(", ")}`));
  }
  return Effect.succeed(lane);
};

const parseResetSource = (args: Map<string, string | true>, lane: IngestLane): Effect.Effect<ResetSource | undefined, KnowledgeIngestError> => {
  if (!args.has("--reset-source")) return Effect.succeed(undefined);
  const source = stringArg(args, "--reset-source", "");
  if (!isResetSource(source)) {
    return Effect.fail(ingestError(`--reset-source must be one of: ${RESET_SOURCES.join(", ")}`));
  }
  if (lane !== "wiki") {
    return Effect.fail(ingestError("--reset-source wiki requires --lane wiki"));
  }
  return Effect.succeed(source);
};

const isUnderTestRunner = Effect.gen(function* () {
  const nodeEnv = yield* Config.option(Config.String("NODE_ENV"));
  const bunTest = yield* Config.option(Config.String("BUN_TEST"));
  return Option.contains(nodeEnv, "test") || Option.isSome(bunTest);
});

// Removes dead wiki ids from the pre-`~` encoding. This is the supported repeatable repair path.
function resetWikiSource(store: ReturnType<typeof openKnowledgeStore>, dryRun: boolean): ResetResult {
  return immediateTransaction(store.db, () => {
    const wikiSections = store.db.query<{ count: number }, []>("SELECT count(*) AS count FROM wiki_section").get()!.count;
    const watermarks = store.db.query<{ count: number }, []>(
      "SELECT count(*) AS count FROM source_watermark WHERE source = 'wiki'",
    ).get()!.count;
    const indexTasks = store.db.query<{ count: number }, []>(
      "SELECT count(*) AS count FROM index_task WHERE pathway = 'archival_ingest' AND json_extract(payload, '$.source') = 'wiki'",
    ).get()!.count;
    if (!dryRun) {
      store.db.run("DELETE FROM wiki_section");
      store.db.run("DELETE FROM source_watermark WHERE source = 'wiki'");
      store.db.run("DELETE FROM index_task WHERE pathway = 'archival_ingest' AND json_extract(payload, '$.source') = 'wiki'");
    }
    return { source: "wiki", wikiSections, watermarks, indexTasks };
  });
}

export function kg2Ingest(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(kg2IngestEffect(globals, args));
}

export const kg2IngestEffect = (globals: GlobalArgs, args: Map<string, string | true>) => Effect.gen(function* () {
  if (!args.has("--knowledge-root") && (yield* isUnderTestRunner)) {
    return yield* ingestError("kg2-ingest refuses to touch the default knowledge root under a test runner; pass --knowledge-root <temp dir>");
  }
  const lane = yield* parseLane(args);
  const resetSource = yield* parseResetSource(args, lane);
  const reattribute = args.has("--reattribute");
  if (reattribute && lane !== "prs" && lane !== "sync" && lane !== "all") {
    return yield* ingestError("--reattribute requires --lane prs, --lane sync, or --lane all");
  }
  const dryRun = args.has("--dry-run");
  const gameId = globals.gameId ?? "melee";
  const gameRootOverride = stringArg(args, "--game-root", "");
  const defaultKnowledgeRoot = gameRootOverride
    ? resolve(gameRootOverride, "knowledge")
    : yield* gameKnowledgeRootEffect(gameId);
  const knowledgeRoot = resolve(stringArg(args, "--knowledge-root", defaultKnowledgeRoot));
  const defaults = resolveIngestPaths(knowledgeRoot);
  const gameRoot = gameRootOverride ? resolve(gameRootOverride) : dirname(knowledgeRoot);
  const sources = existsSync(resolve(gameRoot, "game.json")) ? yield* loadGameSourcesEffect(gameRoot, gameId) : undefined;
  if (sources) {
    const enabled = sources.filter(source => source.configuration.enabled);
    for (const kind of ["pr", "discord", "wiki"] as const) {
      if (enabled.filter(source => source.identity.kind === kind).length > 1) return yield* ingestError(`Legacy ingest supports one ${kind} source per game; use source-isolated adapters for multiple sources`);
    }
    for (const source of enabled) {
      const root = yield* configuredSourcePathEffect(gameRoot, source, "capture_root");
      if (source.identity.kind === "pr") defaults.prsRoot = yield* sourceConfigPathEffect(root, String(source.configuration.scope.prs_subdir ?? "."));
      if (source.identity.kind === "wiki") defaults.wikiDataRoot = root;
      if (source.identity.kind === "discord") {
        defaults.discordRawRoot = root;
        defaults.discordChannelsConfigPath = yield* configuredSourcePathEffect(gameRoot, source, "channels_config");
      }
    }
  }
  const checkout = yield* resolveKnowledgeCheckoutEffect({
    gameId,
    stateDir: globals.stateDir ?? resolve(dirname(knowledgeRoot), "state"),
    explicitCheckoutRoot: args.has("--checkout-root")
      ? stringArg(args, "--checkout-root", "")
      : undefined,
    explicitReportPath: args.has("--report") ? stringArg(args, "--report", "") : undefined,
  });
  const paths: IngestPaths = {
    ...defaults,
    reportPath: checkout.reportPath,
    checkoutRoot: checkout.checkoutRoot,
    orchestratorDbPath: resolve(stringArg(args, "--orchestrator-db", defaults.orchestratorDbPath)),
  };
  yield* Console.log(`[kg2-ingest] checkout ${checkout.checkoutRoot} @ ${checkout.headRevision} (${checkout.source})`);
  const temporaryRoot = dryRun && !existsSync(knowledgeStorePath(knowledgeRoot))
    ? yield* fromSync(() => mkdtempSync(resolve(tmpdir(), "kg2-ingest-")))
    : undefined;
  const storeRoot = temporaryRoot ?? knowledgeRoot;
  const results: Record<string, unknown> = {};
  const selected = (candidate: IndividualIngestLane) => {
    const kind = candidate === "prs" ? "pr" : candidate;
    if (sources && ["pr", "discord", "wiki"].includes(kind)) {
      const source = sources.find(source => source.identity.kind === kind && source.configuration.enabled);
      if (!source || (lane === "sync" && source.configuration.refresh !== "each_sync")) return false;
    }
    return lane === candidate
    || (lane === "sync" && SYNC_LANES.includes(candidate))
    || lane === "bootstrap"
    || (lane === "all" && candidate !== "wiki");
  };
  const skip = (candidate: string, input: string) => Effect.gen(function* () {
    results[candidate] = { status: "unavailable", reason: `input not found: ${input}` };
    if (lane === "bootstrap" && candidate !== "attempts") return yield* ingestError(`Bootstrap ${candidate}: input not found: ${input}`);
    yield* Console.error(`[kg2-ingest] skipping ${candidate}: input not found: ${input}`);
  });
  const prIdentity = sources?.find(source => source.identity.kind === "pr" && source.configuration.enabled)?.identity;

  yield* Effect.gen(function* () {
    const store = yield* openKnowledgeStoreEffect({ knowledgeRoot: storeRoot });
    yield* Effect.gen(function* () {
      if (lane === "all" || lane === "sync") {
        yield* Console.error("[kg2-ingest] wiki skipped by design; run with --lane wiki to import it");
      }
      // Reconcile first so rename continuity is available to PR tasks as renamed_from.
      if (selected("reconcile")) {
        if (existsSync(paths.reportPath)) results.reconcile = yield* fromSync(() => reconcileReport(store, {
          reportPath: paths.reportPath,
          headRevision: checkout.headRevision,
          dryRun,
        }));
        else yield* skip("reconcile", paths.reportPath);
      }
      if (selected("entities")) {
        if (!existsSync(paths.reportPath)) yield* skip("entities", paths.reportPath);
        else if (!existsSync(paths.checkoutRoot)) yield* skip("entities", paths.checkoutRoot);
        else results.entities = yield* fromSync(() => extractEntities(store, { reportPath: paths.reportPath, checkoutRoot: paths.checkoutRoot, dryRun }));
      }
      if (selected("prs")) {
        if (existsSync(paths.prsRoot)) {
          results.prs = yield* fromSync(() => importPrs(store, {
            prsRoot: paths.prsRoot,
            dryRun,
            reattribute,
            ...(prIdentity ? { sourceIdentity: { ...prIdentity, kind: "pr" as const } } : {}),
          }));
        } else yield* skip("prs", paths.prsRoot);
      }
      if (selected("discord")) {
        if (!existsSync(paths.discordRawRoot)) yield* skip("discord", paths.discordRawRoot);
        else if (!existsSync(paths.discordChannelsConfigPath)) yield* skip("discord", paths.discordChannelsConfigPath);
        else results.discord = yield* fromSync(() => importDiscord(store, { rawRoot: paths.discordRawRoot, channelsConfigPath: paths.discordChannelsConfigPath, dryRun }));
      }
      if (resetSource === "wiki") results.reset = yield* fromSync(() => resetWikiSource(store, dryRun));
      if (selected("wiki")) {
        if (existsSync(paths.wikiDataRoot)) results.wiki = yield* fromSync(() => importWiki(store, { dataRoot: paths.wikiDataRoot, dryRun }));
        else yield* skip("wiki", paths.wikiDataRoot);
      }
      if (selected("attempts")) {
        if (existsSync(paths.orchestratorDbPath)) results.attempts = yield* fromSync(() => importAttempts(store, { orchestratorDbPath: paths.orchestratorDbPath, gameId, repoRoot: paths.checkoutRoot, dryRun }));
        else yield* skip("attempts", paths.orchestratorDbPath);
      }
      yield* Console.log(JSON.stringify({ lane, dryRun, results }, null, 2));
    }).pipe(Effect.ensuring(Effect.sync(() => store.close())));
  }).pipe(Effect.ensuring(Effect.sync(() => {
    if (temporaryRoot) rmSync(temporaryRoot, { recursive: true, force: true });
  })));
});
