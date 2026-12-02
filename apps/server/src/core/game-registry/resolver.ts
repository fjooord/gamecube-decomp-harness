import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gameLayoutPath, readGameDescriptorConfigEffect, readObject } from "./config.js";
import type { GameFormattingConfig, GameSymbolCheckConfig } from "./build-layout.js";
import { Effect, Schema } from "effect";
import { runSync } from "@server/core/shared/run";
import { GameConfigError } from "./errors.js";

export interface GameValidationDefaults {
  qaTarget?: string | undefined;
  reportPath?: string | undefined;
  reportChangesPath?: string | undefined;
  objdiffPath?: string | undefined;
  /** Game-owned vendor paths excluded from worker target admission. */
  targetExcludePrefixes?: string[] | undefined;
  addressNamedStaticDataAllowlist?: AddressNamedStaticDataAllowlistEntry[] | undefined;
  /** Per-attempt worker micro-gate: fail attempts whose rebuilt TU loses an exact non-code section. */
  workerSectionParityGate?: boolean | undefined;
  /** Per-attempt worker micro-gate: fail attempts whose rebuilt TU references symbols outside the link universe. */
  workerUndefinedSymbolGate?: boolean | undefined;
  /** Per-attempt worker micro-gate: fail attempts whose diff adds banned idioms (section-order hacks, bare short/long, K&R declarations). */
  workerBannedIdiomGate?: boolean | undefined;
  /** Per-attempt worker micro-gate: fail attempts whose changed sources are not clang-formatted (requires `formatting`). */
  workerFormattingGate?: boolean | undefined;
  /** Upstream CI clang-format policy; unset skips every formatting gate and step. */
  formatting?: GameFormattingConfig | undefined;
  /** Per-attempt worker micro-gate: fail attempts whose changed units report new map-symbol validation errors (requires `symbolCheck`). */
  workerSymbolValidationGate?: boolean | undefined;
  /** Upstream CI map-symbol validator; unset skips the symbol_validation gate and the boundary/Sync symbol-check. */
  symbolCheck?: GameSymbolCheckConfig | undefined;
  /** Refuse epoch admission when the knowledge board lacks fresh objdiff report provenance. */
  epochAdmissionFreshReportGate?: boolean | undefined;
  /** Refuse candidate spikes above this multiple of a recent non-empty epoch. */
  epochAdmissionCandidateMultiple?: number | undefined;
  /** Refuse epochs with more candidates than this absolute limit. */
  epochAdmissionCandidateCap?: number | undefined;
  /** Retry failed epoch boundaries with persisted exponential backoff. */
  epochBoundaryRetryEnabled?: boolean | undefined;
  epochBoundaryRetryMaxAttempts?: number | undefined;
  epochBoundaryRetryBaseMs?: number | undefined;
  epochBoundaryRetryMaxMs?: number | undefined;
}

export const AddressNamedStaticDataAllowlistEntry = Schema.Struct({
  symbol: Schema.mutableKey(Schema.String),
  file: Schema.mutableKey(Schema.optional(Schema.String)),
  reason: Schema.mutableKey(Schema.optional(Schema.String))
})
export type AddressNamedStaticDataAllowlistEntry = typeof AddressNamedStaticDataAllowlistEntry.Type

export const GameDashboardDefaults = Schema.Struct({
  agentTimeoutSeconds: Schema.mutableKey(Schema.optional(Schema.Number)),
  goalValue: Schema.mutableKey(Schema.optional(Schema.Number))
})
export type GameDashboardDefaults = typeof GameDashboardDefaults.Type

export const GamePrDefaults = Schema.Struct({
  groupMode: Schema.mutableKey(Schema.optional(Schema.String)),
  titlePrefix: Schema.mutableKey(Schema.optional(Schema.String)),
  branchPrefix: Schema.mutableKey(Schema.optional(Schema.String)),
  maxFilesPerPr: Schema.mutableKey(Schema.optional(Schema.Number)),
  splitStrategy: Schema.mutableKey(Schema.optional(Schema.String)),
  improvementMinGainPoints: Schema.mutableKey(Schema.optional(Schema.Number)),
  improvementMinMatchedBytes: Schema.mutableKey(Schema.optional(Schema.Number))
})
export type GamePrDefaults = typeof GamePrDefaults.Type

export const GameKnowledgeConfig = Schema.Struct({
  globalSources: Schema.mutableKey(Schema.optional(Schema.mutable(Schema.Array(Schema.String)))),
  gameSources: Schema.mutableKey(Schema.optional(Schema.mutable(Schema.Array(Schema.String))))
})
export type GameKnowledgeConfig = typeof GameKnowledgeConfig.Type

/**
 * How far matching goes on stack frames. `match_frame` (Melee) lets workers
 * fix frame size; `stop_at_frame` (SMS) treats a function whose only
 * difference from the target is frame size or r1 stack offsets as done, and
 * bans edits whose only effect is the stack frame.
 */
export const STACK_FRAME_POLICIES = ["match_frame", "stop_at_frame"] as const;
export type StackFramePolicy = (typeof STACK_FRAME_POLICIES)[number];

/**
 * The steering gate (SMS real-codegen). `off` never runs it; `shadow` runs it
 * on every eligible attempt and only records; `enforce` rejects attempts whose
 * match depends on behaviour-identical (steering) edits.
 */
export const STEERING_GATE_MODES = ["off", "shadow", "enforce"] as const;
export type SteeringGateMode = (typeof STEERING_GATE_MODES)[number];

/**
 * What earns a worker a budget extension (+2 attempts). `score` (Melee): a
 * raised match score. `certified` (SMS): only a raised certified high-water
 * mark, or a certificate for a target that had none (closing an unverified
 * match); resubmitted or reshuffled code earns nothing.
 */
export const BUDGET_EXTENSION_MODES = ["score", "certified"] as const;
export type BudgetExtensionMode = (typeof BUDGET_EXTENSION_MODES)[number];
export const DEFAULT_BUDGET_EXTENSION: BudgetExtensionMode = "score";

/**
 * How a boundary sync resolves a function both sides changed in a conflicting
 * hunk. `score` (Melee): the higher report score wins. `certified` (SMS):
 * upstream wins unless ours is gate-certified and scores strictly higher; an
 * uncertified ours that scores higher is requeued as an open target. Applies
 * only while the steering gate is active.
 */
export const GAME_SYNC_MERGE_POLICIES = ["score", "certified"] as const;
export type GameSyncMergePolicy = (typeof GAME_SYNC_MERGE_POLICIES)[number];
export const DEFAULT_GAME_SYNC_MERGE_POLICY: GameSyncMergePolicy = "score";

export interface GameMatchingConfig {
  stackFramePolicy?: StackFramePolicy | undefined;
  steeringGate?: SteeringGateMode | undefined;
  /** Unset = `score`; read through `matchingBudgetExtension`. */
  budgetExtension?: BudgetExtensionMode | undefined;
  /** Unset = `score`; read through `matchingSyncMergePolicy`. */
  syncMergePolicy?: GameSyncMergePolicy | undefined;
  /**
   * objdiff module names that prefix report units but not the units steering
   * state stores (SMS `["mario"]`: report `mario/Animal/AnimalBase`, steering
   * `Animal/AnimalBase`). Unset = none (Melee): units compare as written.
   * Read through `run-state/unit-key.ts`.
   */
  unitModulePrefixes?: string[] | undefined;
}

/**
 * Order and scope (SMS): `off` never consults class readiness; `shadow`
 * records what would be blocked, deferred or rejected; `enforce` blocks
 * order-gated functions whose classes are not ready, admits other not-ready
 * functions after ready ones, and rejects out-of-scope edits.
 */
export const ORDERING_MODES = ["off", "shadow", "enforce"] as const;
export type OrderingMode = (typeof ORDERING_MODES)[number];

export const GameOrderingScope = Schema.Struct({
  /** Soft limit (warnings only): foreign headers touched by one change. */
  maxForeignHeaders: Schema.mutableKey(Schema.optional(Schema.Number)),
  /** Soft limit (warnings only): changed lines in foreign headers. */
  maxForeignHeaderLines: Schema.mutableKey(Schema.optional(Schema.Number))
})
export type GameOrderingScope = typeof GameOrderingScope.Type

export interface GameOrderingConfig {
  mode: OrderingMode;
  /** Globs (fnmatch, `*` crosses `/`) of order-gated source paths such as registries. */
  gatedPaths: string[];
  scope?: GameOrderingScope | undefined;
  /**
   * Registry classes (SMS `MarNameRefGen`) whose name tables are filled in a
   * fixed order; unset = none. Read through `orderingRegistries`.
   */
  registries?: string[] | undefined;
}

export const GameSandboxResourceClass = Schema.Struct({
  cpu: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  memory_gib: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  disk_gib: Schema.mutableKey(Schema.optionalKey(Schema.Number))
})
export type GameSandboxResourceClass = typeof GameSandboxResourceClass.Type

export const GameSandboxProfileConfig = Schema.Struct({
  resource_class: Schema.mutableKey(Schema.optional(GameSandboxResourceClass)),
  snapshot_name: Schema.mutableKey(Schema.optional(Schema.String)),
  snapshot_baked_rev: Schema.mutableKey(Schema.optional(Schema.String)),
  workspace_root: Schema.mutableKey(Schema.optional(Schema.String)),
  /** Multiplier for CPU-sensitive tool timeout defaults; must be positive. */
  timeout_scale: Schema.mutableKey(Schema.optional(Schema.Number))
})
export type GameSandboxProfileConfig = typeof GameSandboxProfileConfig.Type

export const GameSandboxConfig = Schema.Struct({
  ...GameSandboxProfileConfig.fields,
  default_profile: Schema.mutableKey(Schema.optional(Schema.String)),
  /** Profile used for Daytona builds (Sync, settlement, final validation, CI); defaults to default_profile. */
  build_profile: Schema.mutableKey(Schema.optional(Schema.String)),
  profiles: Schema.mutableKey(Schema.optional(Schema.Record(Schema.String, Schema.mutableKey(GameSandboxProfileConfig))))
})
export type GameSandboxConfig = typeof GameSandboxConfig.Type

export interface SandboxRuntimeOptions {
  resource_class: Required<GameSandboxResourceClass>;
  snapshot_name: string;
  snapshot_baked_rev: string;
  workspace_root: string;
}

export interface ResolvedSandboxProfile extends SandboxRuntimeOptions {
  timeout_scale: number;
}

export interface ResolvedSandboxConfig extends ResolvedSandboxProfile {
  default_profile: string;
  build_profile: string;
  profiles: Record<string, ResolvedSandboxProfile>;
}

export interface GameDescriptor {
  id: string;
  displayName?: string | undefined;
  kind?: string | undefined;
  repoRoot?: string | undefined;
  stateDir?: string | undefined;
  graphDb?: string | undefined;
  processName?: string | undefined;
  baseRef?: string | undefined;
  localEnv?: string | undefined;
  validation?: GameValidationDefaults | undefined;
  dashboard?: GameDashboardDefaults | undefined;
  pr?: GamePrDefaults | undefined;
  knowledge?: GameKnowledgeConfig | undefined;
  matching?: GameMatchingConfig | undefined;
  /** Optional; absent stays absent so unconfigured games keep their configuration fingerprint. */
  ordering?: GameOrderingConfig | undefined;
  sandbox?: GameSandboxConfig | undefined;
}

export const GamesConfig = Schema.Struct({
  defaultGame: Schema.mutableKey(Schema.optional(Schema.String))
})
export type GamesConfig = typeof GamesConfig.Type

export interface GameResolveOverrides {
  displayName?: string | undefined;
  kind?: string | undefined;
  repoRoot?: string | undefined;
  stateDir?: string | undefined;
  graphDb?: string | undefined;
  processName?: string | undefined;
  baseRef?: string | undefined;
  localEnv?: string | undefined;
  validation?: GameValidationDefaults | undefined;
  dashboard?: GameDashboardDefaults | undefined;
  pr?: GamePrDefaults | undefined;
  sandbox?: GameSandboxConfig | undefined;
}

export interface GameResolveOptions {
  gameId?: string | undefined;
  orchestratorRoot?: string | undefined;
  useDefaultGame?: boolean | undefined;
  explicitOverrides?: GameResolveOverrides | undefined;
  explicitOverrideBaseDir?: string | undefined;
}

export interface ResolvedGame {
  gameId: string;
  displayName: string;
  kind: string;
  repoRoot: string;
  stateDir: string;
  graphDbPath: string;
  processName: string;
  baseRef: string;
  localEnvPath: string;
  validation: ResolvedGameValidation;
  dashboard: Required<GameDashboardDefaults>;
  pr: Required<GamePrDefaults>;
  knowledge: Required<GameKnowledgeConfig>;
  matching: ResolvedGameMatching;
  /** Present only when game.json configures `ordering`. */
  ordering?: GameOrderingConfig | undefined;
  sandbox: ResolvedSandboxConfig;
  orchestratorRoot: string;
  gamesRoot: string;
  gameDir: string;
  descriptorPath: string;
  localOverridePath?: string | undefined;
  warnings: string[];
}

/** `budgetExtension` and `syncMergePolicy` stay unset for unconfigured games so their configuration fingerprint is stable. */
export type ResolvedGameMatching = Required<Omit<GameMatchingConfig, "budgetExtension" | "syncMergePolicy" | "unitModulePrefixes">> & Pick<GameMatchingConfig, "budgetExtension" | "syncMergePolicy" | "unitModulePrefixes">;

/** The game's budget-extension rule (`matching.budgetExtension`, default `score`). */
export function matchingBudgetExtension(game: { matching?: Pick<GameMatchingConfig, "budgetExtension"> | null | undefined } | null | undefined): BudgetExtensionMode {
  return game?.matching?.budgetExtension ?? DEFAULT_BUDGET_EXTENSION;
}

/** The game's boundary-sync conflict rule (`matching.syncMergePolicy`, default `score`). */
export function matchingSyncMergePolicy(game: { matching?: Pick<GameMatchingConfig, "syncMergePolicy"> | null | undefined } | null | undefined): GameSyncMergePolicy {
  return game?.matching?.syncMergePolicy ?? DEFAULT_GAME_SYNC_MERGE_POLICY;
}

/** The game's fixed-order registry classes (`ordering.registries`, default none). */
export function orderingRegistries(game: { ordering?: Pick<GameOrderingConfig, "registries"> | null | undefined } | null | undefined): string[] {
  return [...(game?.ordering?.registries ?? [])];
}

/** Optional keys stay unset for unconfigured games so their configuration fingerprint is stable. */
const OptionalValidationKey = Schema.Literals(["targetExcludePrefixes", "formatting", "symbolCheck"])
type OptionalValidationKey = typeof OptionalValidationKey.Type
export type ResolvedGameValidation = Required<Omit<GameValidationDefaults, OptionalValidationKey>> & Pick<GameValidationDefaults, OptionalValidationKey>;

export const GameSummary = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  displayName: Schema.mutableKey(Schema.String),
  kind: Schema.mutableKey(Schema.String),
  repoRoot: Schema.mutableKey(Schema.String),
  stateDir: Schema.mutableKey(Schema.String),
  graphDbPath: Schema.mutableKey(Schema.String),
  processName: Schema.mutableKey(Schema.String),
  baseRef: Schema.mutableKey(Schema.String),
  descriptorPath: Schema.mutableKey(Schema.String),
  localOverridePath: Schema.mutableKey(Schema.optional(Schema.String)),
  repoRootExists: Schema.mutableKey(Schema.Boolean),
  stateDirExists: Schema.mutableKey(Schema.Boolean),
  graphDbExists: Schema.mutableKey(Schema.Boolean)
})
export type GameSummary = typeof GameSummary.Type

const gameIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

const defaultValidation: Required<Omit<GameValidationDefaults, "formatting" | "symbolCheck">> = {
  qaTarget: "changes_all",
  reportPath: "build/GALE01/report.json",
  reportChangesPath: "build/GALE01/report_changes.json",
  objdiffPath: "objdiff.json",
  targetExcludePrefixes: [],
  addressNamedStaticDataAllowlist: [],
  workerSectionParityGate: true,
  workerUndefinedSymbolGate: true,
  workerBannedIdiomGate: true,
  workerFormattingGate: true,
  workerSymbolValidationGate: true,
  epochAdmissionFreshReportGate: true,
  epochAdmissionCandidateMultiple: 4,
  epochAdmissionCandidateCap: 500,
  epochBoundaryRetryEnabled: true,
  epochBoundaryRetryMaxAttempts: 5,
  epochBoundaryRetryBaseMs: 120_000,
  epochBoundaryRetryMaxMs: 1_800_000,
};

const defaultDashboard: Required<GameDashboardDefaults> = {
  agentTimeoutSeconds: 1800,
  goalValue: 100,
};

const defaultPr: Required<GamePrDefaults> = {
  groupMode: "melee-subsystem",
  titlePrefix: "Melee decomp",
  branchPrefix: "pr-split",
  maxFilesPerPr: 30,
  splitStrategy: "deterministic",
  improvementMinGainPoints: 2,
  improvementMinMatchedBytes: 64,
};

const defaultKnowledge: Required<GameKnowledgeConfig> = {
  globalSources: [
    "past_prs",
    "decomp_standards",
  ],
  gameSources: ["code_graph"],
};

const defaultMatching: Required<Omit<GameMatchingConfig, "budgetExtension" | "syncMergePolicy" | "unitModulePrefixes">> = {
  stackFramePolicy: "match_frame",
  steeringGate: "off",
};

const defaultSandbox: SandboxRuntimeOptions = {
  resource_class: {
    cpu: 2,
    memory_gib: 4,
    disk_gib: 5,
  },
  snapshot_name: "",
  snapshot_baked_rev: "",
  workspace_root: "/work/game",
};

function repoRootFromModule(): string {
  return fileURLToPath(new URL("../../../../..", import.meta.url));
}

export function orchestratorRoot(root?: string): string {
  return resolve(root ?? repoRootFromModule());
}

export function gamesRoot(root = orchestratorRoot()): string {
  return resolve(root, "games");
}

const fail = (message: string) => new GameConfigError({ message });

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const readOptionalJsonObject = (path: string) => (existsSync(path) ? readObject(path) : Effect.succeed(null));

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringArrayField(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) : undefined;
}

const includes = (values: readonly string[], value: unknown): value is string =>
  typeof value === "string" && values.includes(value);

const addressNamedStaticDataAllowlistField = Effect.fn("addressNamedStaticDataAllowlistField")(function* (value: unknown) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return yield* fail("validation.addressNamedStaticDataAllowlist must be an array");
  const entries: AddressNamedStaticDataAllowlistEntry[] = [];
  for (const [index, entry] of value.entries()) {
    if (typeof entry === "string" && entry.trim()) {
      entries.push({ symbol: entry.trim() });
      continue;
    }
    if (!isObject(entry)) {
      return yield* fail(`validation.addressNamedStaticDataAllowlist[${index}] must be a symbol string or object`);
    }
    const symbol = stringField(entry.symbol);
    if (!symbol) return yield* fail(`validation.addressNamedStaticDataAllowlist[${index}].symbol must be a non-empty string`);
    if (entry.file !== undefined && !stringField(entry.file)) {
      return yield* fail(`validation.addressNamedStaticDataAllowlist[${index}].file must be a non-empty string`);
    }
    if (entry.reason !== undefined && !stringField(entry.reason)) {
      return yield* fail(`validation.addressNamedStaticDataAllowlist[${index}].reason must be a non-empty string`);
    }
    const file = stringField(entry.file);
    const reason = stringField(entry.reason);
    entries.push({ symbol, ...(file ? { file } : {}), ...(reason ? { reason } : {}) });
  }
  return entries;
});

const CLANG_FORMAT_VERSION_RE = /^\d+\.\d+\.\d+$/;

const formattingField = Effect.fn("formattingField")(function* (value: unknown) {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) return yield* fail("validation.formatting must be an object");
  const version = stringField(value.clangFormatVersion);
  if (!version || !CLANG_FORMAT_VERSION_RE.test(version.trim())) {
    return yield* fail("validation.formatting.clangFormatVersion must be an exact major.minor.patch version");
  }
  return { clangFormatVersion: version.trim() } satisfies GameFormattingConfig;
});

const CHECKOUT_RELATIVE_PATH_RE = /^(?!\/)(?!\.\.(?:\/|$))(?:[^\0\n]+\/)*[^\0\n]+$/;

const checkoutRelativePath = (path: string | undefined): path is string =>
  path !== undefined && path !== "" && CHECKOUT_RELATIVE_PATH_RE.test(path) && !path.split("/").includes("..");

const symbolCheckField = Effect.fn("symbolCheckField")(function* (value: unknown) {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) return yield* fail("validation.symbolCheck must be an object");
  const script = stringField(value.script)?.trim();
  const map = stringField(value.map)?.trim();
  if (!checkoutRelativePath(script)) return yield* fail("validation.symbolCheck.script must be a checkout-relative path");
  if (!checkoutRelativePath(map)) return yield* fail("validation.symbolCheck.map must be a checkout-relative path");
  return { script, map } satisfies GameSymbolCheckConfig;
});

const booleanEntry = <K extends string>(key: K, value: unknown): { [P in K]?: boolean } =>
  (typeof value === "boolean" ? { [key]: value } : {}) as { [P in K]?: boolean };

const validationFromObject = Effect.fn("validationFromObject")(function* (value: unknown) {
  if (!isObject(value)) return undefined;
  const addressNamedStaticDataAllowlist = yield* addressNamedStaticDataAllowlistField(value.addressNamedStaticDataAllowlist);
  const formatting = yield* formattingField(value.formatting);
  const symbolCheck = yield* symbolCheckField(value.symbolCheck);
  return {
    qaTarget: stringField(value.qaTarget),
    reportPath: stringField(value.reportPath),
    reportChangesPath: stringField(value.reportChangesPath),
    objdiffPath: stringField(value.objdiffPath),
    targetExcludePrefixes: stringArrayField(value.targetExcludePrefixes),
    addressNamedStaticDataAllowlist,
    ...booleanEntry("workerSectionParityGate", value.workerSectionParityGate),
    ...booleanEntry("workerUndefinedSymbolGate", value.workerUndefinedSymbolGate),
    ...booleanEntry("workerBannedIdiomGate", value.workerBannedIdiomGate),
    ...booleanEntry("workerFormattingGate", value.workerFormattingGate),
    formatting,
    ...booleanEntry("workerSymbolValidationGate", value.workerSymbolValidationGate),
    symbolCheck,
    ...booleanEntry("epochAdmissionFreshReportGate", value.epochAdmissionFreshReportGate),
    epochAdmissionCandidateMultiple: numberField(value.epochAdmissionCandidateMultiple),
    epochAdmissionCandidateCap: numberField(value.epochAdmissionCandidateCap),
    ...booleanEntry("epochBoundaryRetryEnabled", value.epochBoundaryRetryEnabled),
    epochBoundaryRetryMaxAttempts: numberField(value.epochBoundaryRetryMaxAttempts),
    epochBoundaryRetryBaseMs: numberField(value.epochBoundaryRetryBaseMs),
    epochBoundaryRetryMaxMs: numberField(value.epochBoundaryRetryMaxMs),
  } satisfies GameValidationDefaults;
});

function dashboardFromObject(value: unknown): GameDashboardDefaults | undefined {
  if (!isObject(value)) return undefined;
  return {
    agentTimeoutSeconds: numberField(value.agentTimeoutSeconds),
    goalValue: numberField(value.goalValue),
  };
}

function prFromObject(value: unknown): GamePrDefaults | undefined {
  if (!isObject(value)) return undefined;
  return {
    groupMode: stringField(value.groupMode),
    titlePrefix: stringField(value.titlePrefix),
    branchPrefix: stringField(value.branchPrefix),
    maxFilesPerPr: numberField(value.maxFilesPerPr),
    splitStrategy: stringField(value.splitStrategy),
    improvementMinGainPoints: numberField(value.improvementMinGainPoints),
    improvementMinMatchedBytes: numberField(value.improvementMinMatchedBytes),
  };
}

const matchingFromObject = Effect.fn("matchingFromObject")(function* (value: unknown) {
  if (!isObject(value)) return undefined;
  const policy = stringField(value.stackFramePolicy);
  if (policy !== undefined && !includes(STACK_FRAME_POLICIES, policy)) {
    return yield* fail(`Invalid matching.stackFramePolicy: ${policy}`);
  }
  const { steeringGate, budgetExtension, syncMergePolicy, unitModulePrefixes } = value;
  if (steeringGate !== undefined && !includes(STEERING_GATE_MODES, steeringGate)) {
    return yield* fail(`Invalid matching.steeringGate: ${String(steeringGate)}`);
  }
  if (budgetExtension !== undefined && !includes(BUDGET_EXTENSION_MODES, budgetExtension)) {
    return yield* fail(`Invalid matching.budgetExtension: ${String(budgetExtension)} (expected score or certified)`);
  }
  if (syncMergePolicy !== undefined && !includes(GAME_SYNC_MERGE_POLICIES, syncMergePolicy)) {
    return yield* fail(`Invalid matching.syncMergePolicy: ${String(syncMergePolicy)} (expected score or certified)`);
  }
  const prefixes = Array.isArray(unitModulePrefixes) ? unitModulePrefixes : undefined;
  if (unitModulePrefixes !== undefined && (prefixes === undefined
    || !prefixes.every((prefix) => typeof prefix === "string" && /^[A-Za-z0-9_.-]+$/.test(prefix)))) {
    return yield* fail(`Invalid matching.unitModulePrefixes: expected module names without "/"`);
  }
  return {
    ...(policy === undefined ? {} : { stackFramePolicy: policy as StackFramePolicy }),
    ...(steeringGate === undefined ? {} : { steeringGate: steeringGate as SteeringGateMode }),
    ...(budgetExtension === undefined ? {} : { budgetExtension: budgetExtension as BudgetExtensionMode }),
    ...(syncMergePolicy === undefined ? {} : { syncMergePolicy: syncMergePolicy as GameSyncMergePolicy }),
    ...(prefixes === undefined ? {} : { unitModulePrefixes: prefixes.map(String) }),
  } satisfies GameMatchingConfig;
});

const ORDERING_KEYS = new Set(["mode", "gatedPaths", "scope", "registries"]);
const ORDERING_SCOPE_KEYS = new Set(["maxForeignHeaders", "maxForeignHeaderLines"]);

/** Strict: unknown keys, bad modes, non-string globs and non-integer limits are errors. */
const orderingFromObject = Effect.fn("orderingFromObject")(function* (value: unknown) {
  if (value === undefined) return undefined;
  if (!isObject(value)) return yield* fail("Invalid ordering: expected an object");
  for (const key of Object.keys(value)) {
    if (!ORDERING_KEYS.has(key)) return yield* fail(`Invalid ordering: unknown key ${key}`);
  }
  if (!includes(ORDERING_MODES, value.mode)) {
    return yield* fail(`Invalid ordering.mode: ${String(value.mode)}`);
  }
  const gatedPaths: unknown = value.gatedPaths ?? [];
  if (!Array.isArray(gatedPaths) || gatedPaths.some((path) => typeof path !== "string" || !path.trim())) {
    return yield* fail("Invalid ordering.gatedPaths: expected an array of non-empty glob strings");
  }
  let scope: GameOrderingScope | undefined;
  if (value.scope !== undefined) {
    if (!isObject(value.scope)) return yield* fail("Invalid ordering.scope: expected an object");
    const limits: { -readonly [K in keyof GameOrderingScope]: GameOrderingScope[K] } = {};
    for (const [key, limit] of Object.entries(value.scope)) {
      if (!ORDERING_SCOPE_KEYS.has(key)) return yield* fail(`Invalid ordering.scope: unknown key ${key}`);
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) {
        return yield* fail(`Invalid ordering.scope.${key}: ${String(limit)} (expected a non-negative integer)`);
      }
      limits[key as keyof GameOrderingScope] = limit;
    }
    scope = limits;
  }
  const registries = value.registries;
  if (registries !== undefined && (!Array.isArray(registries) || registries.some((name) => typeof name !== "string" || !/^[A-Za-z_]\w*$/.test(name)))) {
    return yield* fail("Invalid ordering.registries: expected an array of class names");
  }
  return {
    mode: value.mode as OrderingMode,
    gatedPaths: gatedPaths.map(String),
    ...(scope ? { scope } : {}),
    ...(Array.isArray(registries) ? { registries: registries.map(String) } : {}),
  } satisfies GameOrderingConfig;
});

/** Effective-config constraint: enforced ordering needs the steering run that certifies UNUSED reconstructions. */
const assertOrderingConstraints = Effect.fn("assertOrderingConstraints")(function* (
  game: Pick<ResolvedGame, "gameId" | "matching" | "ordering">,
) {
  if (game.ordering?.mode === "enforce" && game.matching.steeringGate === "off") {
    return yield* fail(`Invalid configuration for ${game.gameId}: ordering.mode enforce requires matching.steeringGate shadow or enforce`);
  }
});

function knowledgeFromObject(value: unknown): GameKnowledgeConfig | undefined {
  if (!isObject(value)) return undefined;
  return {
    globalSources: stringArrayField(value.globalSources),
    gameSources: stringArrayField(value.gameSources),
  };
}

const sandboxProfileFromObject = Effect.fn("sandboxProfileFromObject")(function* (value: unknown) {
  if (!isObject(value)) return undefined;
  const config: GameSandboxProfileConfig = {};
  if (isObject(value.resource_class)) {
    for (const key of ["cpu", "memory_gib", "disk_gib"] as const) {
      const amount = value.resource_class[key];
      if (amount !== undefined && (typeof amount !== "number" || !Number.isInteger(amount) || amount <= 0)) {
        return yield* fail(`Sandbox profile has invalid ${key}: ${String(amount)}`);
      }
    }
    const resourceClass: GameSandboxResourceClass = {};
    const cpu = numberField(value.resource_class.cpu);
    const memoryGiB = numberField(value.resource_class.memory_gib);
    const diskGiB = numberField(value.resource_class.disk_gib);
    if (cpu !== undefined) resourceClass.cpu = cpu;
    if (memoryGiB !== undefined) resourceClass.memory_gib = memoryGiB;
    if (diskGiB !== undefined) resourceClass.disk_gib = diskGiB;
    config.resource_class = resourceClass;
  }
  const snapshotName = stringField(value.snapshot_name);
  if (snapshotName !== undefined) config.snapshot_name = snapshotName;
  const snapshotBakedRev = stringField(value.snapshot_baked_rev);
  if (snapshotBakedRev !== undefined) config.snapshot_baked_rev = snapshotBakedRev;
  const workspaceRoot = stringField(value.workspace_root);
  if (workspaceRoot !== undefined) config.workspace_root = workspaceRoot;
  if (value.timeout_scale !== undefined) {
    const scale = value.timeout_scale;
    if (typeof scale !== "number" || !Number.isFinite(scale) || scale <= 0) {
      return yield* fail(`Sandbox profile has invalid timeout_scale: ${String(scale)}`);
    }
    config.timeout_scale = scale;
  }
  return config;
});

const sandboxFromObject = Effect.fn("sandboxFromObject")(function* (value: unknown) {
  if (!isObject(value)) return undefined;
  const config: GameSandboxConfig = (yield* sandboxProfileFromObject(value)) ?? {};
  const defaultProfile = stringField(value.default_profile);
  if (defaultProfile !== undefined) config.default_profile = defaultProfile;
  const buildProfile = stringField(value.build_profile);
  if (buildProfile !== undefined) config.build_profile = buildProfile;
  if (isObject(value.profiles)) {
    const profiles: Record<string, GameSandboxProfileConfig> = {};
    for (const [name, profile] of Object.entries(value.profiles)) {
      const parsed = yield* sandboxProfileFromObject(profile);
      if (parsed) profiles[name] = parsed;
    }
    if (Object.keys(profiles).length > 0) config.profiles = profiles;
  }
  return config;
});

const descriptorFromObject = Effect.fn("descriptorFromObject")(function* (value: Record<string, unknown>, path: string) {
  const id = stringField(value.id);
  if (!id) return yield* fail(`Game descriptor ${path} is missing id`);
  if (!gameIdPattern.test(id)) return yield* fail(`Invalid game id in ${path}: ${id}`);
  const validation = yield* validationFromObject(value.validation);
  const matching = yield* matchingFromObject(value.matching);
  const ordering = value.ordering === undefined ? undefined : yield* orderingFromObject(value.ordering);
  const sandbox = yield* sandboxFromObject(value.sandbox);
  return {
    id,
    displayName: stringField(value.displayName),
    kind: stringField(value.kind),
    repoRoot: stringField(value.repoRoot),
    stateDir: stringField(value.stateDir),
    graphDb: stringField(value.graphDb),
    processName: stringField(value.processName),
    baseRef: stringField(value.baseRef),
    localEnv: stringField(value.localEnv),
    validation,
    dashboard: dashboardFromObject(value.dashboard),
    pr: prFromObject(value.pr),
    knowledge: knowledgeFromObject(value.knowledge),
    matching,
    ...(value.ordering === undefined ? {} : { ordering }),
    sandbox,
  } satisfies GameDescriptor;
});

type GameOverride = GameResolveOverrides & { id?: string | undefined };

const overrideFromObject = Effect.fn("overrideFromObject")(function* (
  value: Record<string, unknown>,
  path: string,
  expectedId: string,
) {
  const id = stringField(value.id);
  if (id && id !== expectedId) return yield* fail(`Local game override ${path} has id ${id}, expected ${expectedId}`);
  return {
    id,
    displayName: stringField(value.displayName),
    kind: stringField(value.kind),
    repoRoot: stringField(value.repoRoot),
    stateDir: stringField(value.stateDir),
    graphDb: stringField(value.graphDb),
    processName: stringField(value.processName),
    baseRef: stringField(value.baseRef),
    localEnv: stringField(value.localEnv),
    validation: yield* validationFromObject(value.validation),
    dashboard: dashboardFromObject(value.dashboard),
    pr: prFromObject(value.pr),
    sandbox: yield* sandboxFromObject(value.sandbox),
  } satisfies GameOverride;
});

function mergeNested<T extends object>(base: T | undefined, override: T | undefined): T | undefined {
  if (!base && !override) return undefined;
  return { ...(base ?? {}), ...Object.fromEntries(Object.entries(override ?? {}).filter(([, value]) => value !== undefined)) } as T;
}

function mergeSandboxProfile(
  base: GameSandboxProfileConfig | undefined,
  override: GameSandboxProfileConfig | undefined,
): GameSandboxProfileConfig | undefined {
  const merged = mergeNested(base, override);
  if (!merged) return undefined;
  return {
    ...merged,
    resource_class: mergeNested(base?.resource_class, override?.resource_class),
  };
}

function mergeSandbox(
  base: GameSandboxConfig | undefined,
  override: GameSandboxConfig | undefined,
): GameSandboxConfig | undefined {
  const merged = mergeSandboxProfile(base, override);
  if (!merged) return undefined;
  const profileNames = new Set([
    ...Object.keys(base?.profiles ?? {}),
    ...Object.keys(override?.profiles ?? {}),
  ]);
  const profiles = Object.fromEntries(
    [...profileNames].map((name) => [
      name,
      mergeSandboxProfile(base?.profiles?.[name], override?.profiles?.[name]) ?? {},
    ]),
  );
  return {
    ...merged,
    default_profile: override?.default_profile ?? base?.default_profile,
    build_profile: override?.build_profile ?? base?.build_profile,
    ...(Object.keys(profiles).length > 0 ? { profiles } : {}),
  };
}

function mergeDescriptor(base: GameDescriptor, override: GameOverride): GameDescriptor {
  const next: GameDescriptor = { ...base };
  if (override.displayName !== undefined) next.displayName = override.displayName;
  if (override.kind !== undefined) next.kind = override.kind;
  if (override.repoRoot !== undefined) next.repoRoot = override.repoRoot;
  if (override.stateDir !== undefined) next.stateDir = override.stateDir;
  if (override.graphDb !== undefined) next.graphDb = override.graphDb;
  if (override.processName !== undefined) next.processName = override.processName;
  if (override.baseRef !== undefined) next.baseRef = override.baseRef;
  if (override.localEnv !== undefined) next.localEnv = override.localEnv;
  next.validation = mergeNested(base.validation, override.validation);
  next.dashboard = mergeNested(base.dashboard, override.dashboard);
  next.pr = mergeNested(base.pr, override.pr);
  next.knowledge = base.knowledge;
  next.matching = base.matching;
  next.sandbox = mergeSandbox(base.sandbox, override.sandbox);
  return next;
}

const readGamesConfig = Effect.fn("readGamesConfig")(function* (root: string) {
  const raw = yield* readOptionalJsonObject(resolve(gamesRoot(root), "config.json"));
  if (!raw) return {} satisfies GamesConfig;
  return { defaultGame: stringField(raw.defaultGame) } satisfies GamesConfig;
});

function descriptorPathFor(root: string, gameId: string): string | null {
  const descriptorPath = resolve(gamesRoot(root), gameId, "game.json");
  return existsSync(descriptorPath) ? descriptorPath : null;
}

/** The game folders under games/. A transient or unreadable entry is skipped. */
const descriptorIds = Effect.fn("descriptorIds")(function* (root: string) {
  const ids = new Set<string>();
  const dir = gamesRoot(root);
  if (!existsSync(dir)) return [];
  for (const entry of readdirSync(dir)) {
    if (!gameIdPattern.test(entry)) continue;
    const isGameDir = yield* Effect.try(() => statSync(resolve(dir, entry)).isDirectory() && descriptorPathFor(root, entry) !== null).pipe(
      Effect.orElseSucceed(() => false),
    );
    if (isGameDir) ids.add(entry);
  }
  return [...ids].sort();
});

const selectedGameId = Effect.fn("selectedGameId")(function* (options: GameResolveOptions, root: string) {
  const explicit = options.gameId?.trim();
  if (explicit) return explicit;
  if (!options.useDefaultGame) return yield* fail("No game id provided");
  const configDefault = (yield* readGamesConfig(root)).defaultGame;
  if (configDefault) return configDefault;
  const [only, ...others] = yield* descriptorIds(root);
  if (only !== undefined && others.length === 0) return only;
  if (only === undefined) return yield* fail(`No games found under ${gamesRoot(root)}`);
  return yield* fail(`Multiple games are configured (${[only, ...others].join(", ")}); pass --game <id> or set games/config.json defaultGame`);
});

function resolvePathCandidate(value: string | undefined, baseDir: string, fallback: string): string {
  const raw = value || fallback;
  return isAbsolute(raw) ? resolve(raw) : resolve(baseDir, raw);
}

function resolveExplicitPath(value: string | undefined, baseDir: string): string | undefined {
  if (!value) return undefined;
  return isAbsolute(value) ? resolve(value) : resolve(baseDir, value);
}

function requiredNested<T extends object>(defaults: Required<T>, value: T | undefined): Required<T> {
  return { ...defaults, ...(value ?? {}) } as Required<T>;
}

function requiredSandboxProfile(
  base: ResolvedSandboxProfile,
  value: GameSandboxProfileConfig | undefined,
): ResolvedSandboxProfile {
  return {
    resource_class: requiredNested(base.resource_class, value?.resource_class),
    snapshot_name: value?.snapshot_name ?? base.snapshot_name,
    snapshot_baked_rev: value?.snapshot_baked_rev ?? base.snapshot_baked_rev,
    workspace_root: value?.workspace_root ?? base.workspace_root,
    timeout_scale: value?.timeout_scale ?? base.timeout_scale,
  };
}

const requiredSandbox = Effect.fn("requiredSandbox")(function* (value: GameSandboxConfig | undefined) {
  const base: ResolvedSandboxProfile = {
    resource_class: requiredNested(defaultSandbox.resource_class, value?.resource_class),
    snapshot_name: value?.snapshot_name ?? defaultSandbox.snapshot_name,
    snapshot_baked_rev: value?.snapshot_baked_rev ?? defaultSandbox.snapshot_baked_rev,
    workspace_root: value?.workspace_root ?? defaultSandbox.workspace_root,
    timeout_scale: value?.timeout_scale ?? 1,
  };
  const profiles = Object.fromEntries(
    Object.entries(value?.profiles ?? {}).map(([name, profile]) => [
      name,
      requiredSandboxProfile(base, profile),
    ]),
  );
  const defaultProfile = value?.default_profile ?? (Object.keys(profiles).length ? "2-core" : "");
  if (defaultProfile && !profiles[defaultProfile]) {
    return yield* fail(`Sandbox default profile ${defaultProfile} is not defined`);
  }
  const buildProfile = value?.build_profile ?? defaultProfile;
  if (buildProfile && !profiles[buildProfile]) {
    return yield* fail(`Sandbox build profile ${buildProfile} is not defined`);
  }
  for (const [name, profile] of Object.entries({ base, ...profiles })) {
    for (const [resource, amount] of Object.entries(profile.resource_class)) {
      if (!Number.isInteger(amount) || amount <= 0) return yield* fail(`Sandbox profile ${name} has invalid ${resource}: ${amount}`);
    }
    if (!profile.workspace_root.startsWith("/")) return yield* fail(`Sandbox profile ${name} workspace_root must be absolute`);
  }
  return { ...base, default_profile: defaultProfile, build_profile: buildProfile, profiles } satisfies ResolvedSandboxConfig;
});

const selectedSandboxProfile = Effect.fn("selectedSandboxProfile")(function* (
  game: Pick<ResolvedGame, "sandbox"> | null | undefined,
  profileName: string | undefined,
) {
  const sandbox: ResolvedSandboxConfig = game?.sandbox ?? {
    ...defaultSandbox,
    timeout_scale: 1,
    default_profile: "",
    build_profile: "",
    profiles: {},
  };
  const selectedProfile = profileName?.trim() || sandbox.default_profile;
  const selected: ResolvedSandboxProfile | undefined = selectedProfile ? sandbox.profiles[selectedProfile] : sandbox;
  if (!selected) return yield* fail(`Sandbox profile ${selectedProfile} is not defined`);
  return selected;
});

/** Runtime options for Daytona builds (Sync, settlement, final validation, CI). */
export function buildSandboxRuntimeOptions(game?: Pick<ResolvedGame, "sandbox"> | null): SandboxRuntimeOptions {
  return sandboxRuntimeOptions(game, game?.sandbox?.build_profile || undefined);
}

/** CPU-sensitive tool timeout multiplier for a profile; 1 when unset or the profile is unknown. */
export function sandboxTimeoutScale(game?: Pick<ResolvedGame, "sandbox"> | null, profileName?: string): number {
  return runSync(
    selectedSandboxProfile(game, profileName).pipe(
      Effect.map((profile) => profile.timeout_scale ?? 1),
      Effect.catchTag("GameConfigError", () => Effect.succeed(1)),
    ),
  );
}

export function sandboxRuntimeOptions(
  game?: Pick<ResolvedGame, "sandbox"> | null,
  profileName?: string,
): SandboxRuntimeOptions {
  const selected = runSync(selectedSandboxProfile(game, profileName));
  return {
    resource_class: { ...selected.resource_class },
    snapshot_name: selected.snapshot_name,
    snapshot_baked_rev: selected.snapshot_baked_rev,
    workspace_root: selected.workspace_root,
  };
}

function gameWarnings(game: Pick<ResolvedGame, "repoRoot" | "graphDbPath" | "localEnvPath">): string[] {
  const warnings: string[] = [];
  if (!existsSync(game.repoRoot)) warnings.push(`Game checkout does not exist: ${game.repoRoot}`);
  if (!existsSync(dirname(game.graphDbPath))) warnings.push(`Game graph directory does not exist: ${dirname(game.graphDbPath)}`);
  if (!existsSync(game.localEnvPath)) warnings.push(`Game local env does not exist: ${game.localEnvPath}`);
  return warnings;
}

export const resolveGameEffect = Effect.fn("resolveGame")(function* (options: GameResolveOptions = {}) {
  const root = orchestratorRoot(options.orchestratorRoot);
  const gameId = yield* selectedGameId(options, root);
  if (!gameIdPattern.test(gameId)) return yield* fail(`Invalid game id: ${gameId}`);

  const descriptorPath = descriptorPathFor(root, gameId);
  if (!descriptorPath) return yield* fail(`Game descriptor not found for ${gameId}`);
  const gameDir = dirname(descriptorPath);

  const descriptor = yield* descriptorFromObject(yield* readGameDescriptorConfigEffect(descriptorPath), descriptorPath);
  if (descriptor.id !== gameId) return yield* fail(`Game descriptor ${descriptorPath} has id ${descriptor.id}, expected ${gameId}`);

  const localOverridePath = gameLayoutPath(gameDir, "config/local.json");
  const localOverrideRaw = yield* readOptionalJsonObject(localOverridePath);
  const localOverride = localOverrideRaw ? yield* overrideFromObject(localOverrideRaw, localOverridePath, gameId) : {};
  const explicitBase = resolve(options.explicitOverrideBaseDir ?? process.cwd());
  const explicit = options.explicitOverrides ?? {};
  const explicitResolved: GameResolveOverrides = {
    ...explicit,
    repoRoot: resolveExplicitPath(explicit.repoRoot, explicitBase),
    stateDir: resolveExplicitPath(explicit.stateDir, explicitBase),
    graphDb: resolveExplicitPath(explicit.graphDb, explicitBase),
    localEnv: resolveExplicitPath(explicit.localEnv, explicitBase),
  };
  const merged = mergeDescriptor(mergeDescriptor(descriptor, localOverride), explicitResolved);
  const repoRoot = resolvePathCandidate(merged.repoRoot, gameDir, merged.repoRoot ? "" : gameLayoutPath(gameDir, "workspace/checkout"));
  const stateDir = resolvePathCandidate(merged.stateDir, gameDir, merged.stateDir ? "" : gameLayoutPath(gameDir, "runtime/state"));
  const graphDbPath = resolvePathCandidate(merged.graphDb, gameDir, merged.graphDb ? "" : gameLayoutPath(gameDir, "knowledge/graph/graph.sqlite"));
  const localEnvPath = resolvePathCandidate(merged.localEnv, gameDir, merged.localEnv ? "" : gameLayoutPath(gameDir, "config/local.env"));
  const resolved: ResolvedGame = {
    gameId,
    displayName: merged.displayName ?? gameId,
    kind: merged.kind ?? "decomp-project",
    repoRoot,
    stateDir,
    graphDbPath,
    processName: merged.processName ?? `${gameId}-live`,
    baseRef: merged.baseRef ?? "origin/master",
    localEnvPath,
    validation: {
      ...requiredNested(defaultValidation, merged.validation),
      // Unconfigured games retain their existing effective configuration fingerprint.
      targetExcludePrefixes: merged.validation?.targetExcludePrefixes,
      formatting: merged.validation?.formatting,
      symbolCheck: merged.validation?.symbolCheck,
      reportChangesPath: merged.validation?.reportChangesPath
        ?? (merged.validation?.reportPath
          ? `${dirname(merged.validation.reportPath)}/report_changes.json`
          : defaultValidation.reportChangesPath),
    },
    dashboard: requiredNested(defaultDashboard, merged.dashboard),
    pr: requiredNested(defaultPr, merged.pr),
    knowledge: requiredNested(defaultKnowledge, merged.knowledge),
    matching: {
      stackFramePolicy: merged.matching?.stackFramePolicy ?? defaultMatching.stackFramePolicy,
      steeringGate: merged.matching?.steeringGate ?? defaultMatching.steeringGate,
      // Unset unless configured, so unconfigured games keep their configuration fingerprint.
      ...(merged.matching?.budgetExtension === undefined ? {} : { budgetExtension: merged.matching.budgetExtension }),
      ...(merged.matching?.syncMergePolicy === undefined ? {} : { syncMergePolicy: merged.matching.syncMergePolicy }),
      ...(merged.matching?.unitModulePrefixes === undefined ? {} : { unitModulePrefixes: merged.matching.unitModulePrefixes }),
    },
    ...(merged.ordering ? { ordering: merged.ordering } : {}),
    sandbox: yield* requiredSandbox(merged.sandbox),
    orchestratorRoot: root,
    gamesRoot: gamesRoot(root),
    gameDir,
    descriptorPath,
    localOverridePath: localOverrideRaw ? localOverridePath : undefined,
    warnings: [],
  };
  yield* assertOrderingConstraints(resolved);
  resolved.warnings = gameWarnings(resolved);
  return resolved;
});

export function resolveGame(options: GameResolveOptions = {}): ResolvedGame {
  return runSync(resolveGameEffect(options));
}

export function gameToSummary(game: ResolvedGame): GameSummary {
  return {
    id: game.gameId,
    displayName: game.displayName,
    kind: game.kind,
    repoRoot: game.repoRoot,
    stateDir: game.stateDir,
    graphDbPath: game.graphDbPath,
    processName: game.processName,
    baseRef: game.baseRef,
    descriptorPath: game.descriptorPath,
    localOverridePath: game.localOverridePath,
    repoRootExists: existsSync(game.repoRoot),
    stateDirExists: existsSync(game.stateDir),
    graphDbExists: existsSync(game.graphDbPath),
  };
}

export function listGames(options: Pick<GameResolveOptions, "orchestratorRoot"> = {}): GameSummary[] {
  const root = orchestratorRoot(options.orchestratorRoot);
  return runSync(
    descriptorIds(root).pipe(
      Effect.flatMap((ids) => Effect.forEach(ids, (id) => resolveGameEffect({ orchestratorRoot: root, gameId: id }).pipe(Effect.map(gameToSummary)))),
    ),
  );
}
