import { applyBackfillConfigEffect } from "./backfill-config.js";
import { resolve } from "node:path";
import { resolveGameEffect, type ResolvedGame } from "./resolver.js";
import type { RunGameMetadata } from "@server/core/shared/types";
import { DEFAULT_PI_MODEL, DEFAULT_PI_PROVIDER, DEFAULT_PI_THINKING_LEVEL } from "./runtime-defaults.js";
import { resolveOrchestratorLayoutEffect } from "../config/orchestrator.js";
import { Config, Effect, Option } from "effect";
import { runSync, withEnv } from "@server/core/shared/run";
import { GameConfigError } from "./errors.js";

export interface GlobalArgs {
  repoRoot: string;
  stateDir: string;
  gameId?: string;
  game?: ResolvedGame;
  graphDbPath?: string;
  dryRunAgents: boolean;
  provider: string;
  model: string;
  thinkingLevel: string;
  agentTimeoutSeconds?: number;
  sandboxProfile?: string;
}

export interface ParsedArgs {
  command: string;
  globals: GlobalArgs;
  args: Map<string, string | true>;
}

export const WRITE_SET_WIDENING_MODES = ["off", "shadow", "config", "header"] as const;
export type WriteSetWideningMode = (typeof WRITE_SET_WIDENING_MODES)[number];
/**
 * Owning-header widening is on by default: the rung ladder (target source ->
 * config metadata -> one owning header) plus consumer-scoped validation and
 * boundary confirmation is the safety mechanism. `off` and `shadow` remain as
 * debugging escape hatches, not as the normal operating mode.
 */
export const DEFAULT_WRITE_SET_WIDENING_MODE: WriteSetWideningMode = "header";
export const SYNC_MERGE_POLICIES = ["score", "theirs"] as const;
export type SyncMergePolicy = (typeof SYNC_MERGE_POLICIES)[number];

export interface WriteSetIntegrationFlags {
  /** The highest write-set widening rung enabled for the run. */
  writeSetWidening: WriteSetWideningMode;
}

export const ADVISORY_ADJUDICATION_MODES = ["off", "shadow", "enforce"] as const;
export type AdvisoryAdjudicationMode = (typeof ADVISORY_ADJUDICATION_MODES)[number];
/**
 * Shadow by default: the worker only records a data-only review candidate and
 * the orchestrator adjudicates it later, out of band. `off` is the worker
 * exactly as before; `enforce` adjudicates inline before the checkpoint passes.
 */
export const DEFAULT_ADVISORY_ADJUDICATION_MODE: AdvisoryAdjudicationMode = "shadow";
/** Wins over `--advisory-adjudication` when set; `off` is the kill switch. */
export const ADVISORY_ADJUDICATION_ENV = "ORCH_ADVISORY_ADJUDICATION";
export const CHECKPOINT_KNOWLEDGE_FEED_MODES = ["on", "off"] as const;
export type CheckpointKnowledgeFeedMode = (typeof CHECKPOINT_KNOWLEDGE_FEED_MODES)[number];
export const DEFAULT_CHECKPOINT_KNOWLEDGE_FEED: CheckpointKnowledgeFeedMode = "on";
/** Wins over `--checkpoint-knowledge-feed` when set. */
export const CHECKPOINT_KNOWLEDGE_FEED_ENV = "ORCH_CHECKPOINT_KNOWLEDGE_FEED";
/** Confirmed-good checkpoints fed to the librarian per settled epoch. */
export const DEFAULT_CHECKPOINT_KNOWLEDGE_CAP = 50;
const MODEL_NODE_FLAGS = ["--advisory-adjudication", "--checkpoint-knowledge-feed", "--checkpoint-knowledge-cap"] as const;

export interface ModelNodeFlags {
  /** Threaded to workers through the task file; the feed flags stay in the run-loop process. */
  advisoryAdjudication: AdvisoryAdjudicationMode;
  checkpointKnowledgeFeed: CheckpointKnowledgeFeedMode;
  checkpointKnowledgeCap: number;
}

const fail = (message: string) => new GameConfigError({ message });

const readFlag = Effect.fn("readFlag")(function* (argv: string[], index: number) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) return yield* fail(`Missing value for ${argv[index]}`);
  return value;
});

const parseEffect = Effect.fn("parse")(function* (argv: string[]) {
  const defaultStateRoot = process.cwd();
  let repoRootExplicit = false;
  let stateDirExplicit = false;
  const globals: GlobalArgs = {
    repoRoot: process.cwd(),
    stateDir: "",
    dryRunAgents: false,
    provider: DEFAULT_PI_PROVIDER,
    model: DEFAULT_PI_MODEL,
    thinkingLevel: DEFAULT_PI_THINKING_LEVEL,
  };
  const args = new Map<string, string | true>();
  let command = "";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      return yield* fail("Server job options do not expose a help surface");
    }
    if (!command && !arg.startsWith("--")) {
      command = arg;
      continue;
    }

    if (arg.startsWith("--write-set-widening=")) {
      const value = arg.slice("--write-set-widening=".length);
      if (!value) return yield* fail("Missing value for --write-set-widening");
      args.set("--write-set-widening", value);
      continue;
    }

    if (arg.startsWith("--sync-merge-policy=")) {
      const value = arg.slice("--sync-merge-policy=".length);
      if (!value) return yield* fail("Missing value for --sync-merge-policy");
      args.set("--sync-merge-policy", value);
      continue;
    }

    const modelNodeFlag = MODEL_NODE_FLAGS.find((flag) => arg.startsWith(`${flag}=`));
    if (modelNodeFlag) {
      const value = arg.slice(modelNodeFlag.length + 1);
      if (!value) return yield* fail(`Missing value for ${modelNodeFlag}`);
      args.set(modelNodeFlag, value);
      continue;
    }

    if (arg === "--repo-root") {
      globals.repoRoot = resolve((yield* readFlag(argv, i)));
      repoRootExplicit = true;
      i += 1;
    } else if (arg === "--state-dir") {
      globals.stateDir = resolve((yield* readFlag(argv, i)));
      stateDirExplicit = true;
      i += 1;
    } else if (arg === "--game") {
      globals.gameId = (yield* readFlag(argv, i));
      i += 1;
    } else if (arg === "--dry-run-agents") {
      globals.dryRunAgents = true;
    } else if (arg === "--provider") {
      globals.provider = (yield* readFlag(argv, i));
      i += 1;
    } else if (arg === "--model") {
      globals.model = (yield* readFlag(argv, i));
      i += 1;
    } else if (arg === "--thinking-level") {
      globals.thinkingLevel = (yield* readFlag(argv, i));
      i += 1;
    } else if (arg === "--agent-timeout-seconds") {
      globals.agentTimeoutSeconds = Number((yield* readFlag(argv, i)));
      if (!Number.isFinite(globals.agentTimeoutSeconds) || globals.agentTimeoutSeconds < 0) {
        return yield* fail(`Invalid --agent-timeout-seconds: ${String(argv[i + 1])}`);
      }
      i += 1;
    } else if (arg === "--sandbox-profile") {
      globals.sandboxProfile = (yield* readFlag(argv, i));
      i += 1;
    } else if (arg.startsWith("--")) {
      const value = argv[i + 1];
      if (value && !value.startsWith("--")) {
        args.set(arg, value);
        i += 1;
      } else {
        args.set(arg, true);
      }
    } else {
      return yield* fail(`Unexpected argument: ${arg}`);
    }
  }

  if (!command) command = "status";
  if (globals.gameId) {
    const game = yield* resolveGameEffect({
      gameId: globals.gameId,
      explicitOverrides: {
        repoRoot: repoRootExplicit ? globals.repoRoot : undefined,
        stateDir: stateDirExplicit ? globals.stateDir : undefined,
      },
      explicitOverrideBaseDir: process.cwd(),
    });
    globals.game = game;
    globals.gameId = game.gameId;
    globals.repoRoot = game.repoRoot;
    globals.stateDir = game.stateDir;
    globals.graphDbPath = game.graphDbPath;
    if (command === "kg2-backfill") yield* applyBackfillConfigEffect(game.gameDir, globals, args, argv);
  } else if (!globals.stateDir) {
    globals.stateDir = (yield* resolveOrchestratorLayoutEffect(defaultStateRoot)).stateDir;
  }
  return { command, globals, args } satisfies ParsedArgs;
});

export function parse(argv: string[]): ParsedArgs {
  return runSync(parseEffect(argv));
}

export function gameMetadata(globals: GlobalArgs, overrides: Partial<RunGameMetadata> = {}): RunGameMetadata | undefined {
  const game = globals.game;
  if (!game) return undefined;
  return {
    gameId: game.gameId,
    gameKind: game.kind,
    repoRoot: game.repoRoot,
    stateDir: game.stateDir,
    graphDbPath: game.graphDbPath,
    descriptorPath: game.descriptorPath,
    localOverridePath: game.localOverridePath,
    ...overrides,
  };
}

export function stringArg(args: Map<string, string | true>, name: string, fallback: string): string {
  const value = args.get(name);
  return typeof value === "string" ? value : fallback;
}

export function numberArg(args: Map<string, string | true>, name: string, fallback: number): number {
  return runSync(
    Effect.gen(function* () {
      const raw = args.get(name);
      if (typeof raw !== "string") return fallback;
      const value = Number(raw);
      if (!Number.isFinite(value)) return yield* fail(`${name} must be numeric`);
      return value;
    }),
  );
}

export function booleanArg(args: Map<string, string | true>, name: string): boolean {
  return args.get(name) === true;
}

export function workerSummaryFlag(args: Map<string, string | true>): boolean {
  return booleanArg(args, "--worker-summary");
}

export function librarianConsumerFlag(args: Map<string, string | true>): boolean {
  return booleanArg(args, "--librarian-consumer");
}

const isMode = <T extends string>(modes: readonly T[], value: string): value is T =>
  (modes as readonly string[]).includes(value);

const writeSetWideningArgEffect = Effect.fn("writeSetWideningArg")(function* (args: Map<string, string | true>) {
  const raw = args.get("--write-set-widening");
  const value = (raw === true ? "shadow" : typeof raw === "string" ? raw : DEFAULT_WRITE_SET_WIDENING_MODE).trim().toLowerCase();
  if (!isMode(WRITE_SET_WIDENING_MODES, value)) {
    return yield* fail(`--write-set-widening must be one of: ${WRITE_SET_WIDENING_MODES.join(", ")}`);
  }
  return value;
});

export function writeSetWideningArg(args: Map<string, string | true>): WriteSetWideningMode {
  return runSync(writeSetWideningArgEffect(args));
}

export function syncMergePolicyArg(args: Map<string, string | true>): SyncMergePolicy {
  return runSync(
    Effect.gen(function* () {
      const raw = args.get("--sync-merge-policy");
      if (raw === true) return yield* fail("Missing value for --sync-merge-policy");
      const value = (typeof raw === "string" ? raw : "score").trim().toLowerCase();
      if (!isMode(SYNC_MERGE_POLICIES, value)) {
        return yield* fail(`--sync-merge-policy must be one of: ${SYNC_MERGE_POLICIES.join(", ")}`);
      }
      return value;
    }),
  );
}

export function writeSetIntegrationFlags(args: Map<string, string | true>): WriteSetIntegrationFlags {
  return { writeSetWidening: writeSetWideningArg(args) };
}

/** An environment record a caller passes in place of the process environment. */
type EnvSource = Record<string, string | undefined>;

// Error messages name the source and the allowed modes, never the rejected value.
const modeValue = <T extends string>(raw: unknown, modes: readonly T[], source: string) =>
  Effect.gen(function* () {
    if (raw === true) return yield* fail(`Missing value for ${source}`);
    const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (!isMode(modes, value)) return yield* fail(`${source} must be one of: ${modes.join(", ")}`);
    return value;
  });

/** The flag is validated even when the env var overrides it. */
const modeArg = <T extends string>(
  args: Map<string, string | true>,
  flag: string,
  envName: string,
  modes: readonly T[],
  fallback: T,
) =>
  Effect.gen(function* () {
    const raw = args.get(flag);
    const fromFlag = raw === undefined ? fallback : yield* modeValue(raw, modes, flag);
    const fromEnv = yield* Config.option(Config.String(envName));
    return Option.isNone(fromEnv) ? fromFlag : yield* modeValue(fromEnv.value, modes, envName);
  });

/** Config from the caller's env record, or from the process environment when none is given. */
const fromEnvSource = (env: EnvSource | undefined) =>
  <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> => (env === undefined ? effect : effect.pipe(withEnv(env)));

export function parseAdvisoryAdjudicationMode(raw: unknown, source: string): AdvisoryAdjudicationMode {
  return runSync(modeValue(raw, ADVISORY_ADJUDICATION_MODES, source));
}

const advisoryAdjudicationArgEffect = (args: Map<string, string | true>) =>
  modeArg(args, "--advisory-adjudication", ADVISORY_ADJUDICATION_ENV, ADVISORY_ADJUDICATION_MODES, DEFAULT_ADVISORY_ADJUDICATION_MODE);

const checkpointKnowledgeFeedArgEffect = (args: Map<string, string | true>) =>
  modeArg(args, "--checkpoint-knowledge-feed", CHECKPOINT_KNOWLEDGE_FEED_ENV, CHECKPOINT_KNOWLEDGE_FEED_MODES, DEFAULT_CHECKPOINT_KNOWLEDGE_FEED);

export function advisoryAdjudicationArg(args: Map<string, string | true>, env?: EnvSource): AdvisoryAdjudicationMode {
  return runSync(advisoryAdjudicationArgEffect(args).pipe(fromEnvSource(env)));
}

export function checkpointKnowledgeFeedArg(args: Map<string, string | true>, env?: EnvSource): CheckpointKnowledgeFeedMode {
  return runSync(checkpointKnowledgeFeedArgEffect(args).pipe(fromEnvSource(env)));
}

const checkpointKnowledgeCapArgEffect = Effect.fn("checkpointKnowledgeCapArg")(function* (args: Map<string, string | true>) {
  const raw = args.get("--checkpoint-knowledge-cap");
  if (raw === undefined) return DEFAULT_CHECKPOINT_KNOWLEDGE_CAP;
  const value = typeof raw === "string" && raw.trim() ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value) || value < 1) return yield* fail("--checkpoint-knowledge-cap must be a positive integer");
  return value;
});

export function checkpointKnowledgeCapArg(args: Map<string, string | true>): number {
  return runSync(checkpointKnowledgeCapArgEffect(args));
}

export function modelNodeFlags(args: Map<string, string | true>, env?: EnvSource): ModelNodeFlags {
  return runSync(
    Effect.gen(function* () {
      return {
        advisoryAdjudication: yield* advisoryAdjudicationArgEffect(args),
        checkpointKnowledgeFeed: yield* checkpointKnowledgeFeedArgEffect(args),
        checkpointKnowledgeCap: yield* checkpointKnowledgeCapArgEffect(args),
      };
    }).pipe(fromEnvSource(env)),
  );
}
