import { knowledgeStorePath } from "../../knowledge/paths.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { getWatermark } from "../records/index.js";
import { reanchorCodeDrift, type ReanchorSummary } from "../drift/reanchor.js";
import { openKnowledgeStore, type KnowledgeStore } from "../storage/store.js";
import { importAttempts, type AttemptsImportOptions } from "./attempts.js";
import { importDiscord, type DiscordImportOptions } from "./discord.js";
import { importPrs, type ImportPrsResult, type PrImportOptions } from "./prs.js";
import { reconcileReport, type ReconcileOptions } from "./reconcile.js";
import type {
  AttemptsImportResult,
  DiscordImportResult,
  PrImportResult,
  ReconcileResult,
} from "./types.js";
import { fromPromise, fromSync, type Rejected, runPromise } from "@server/core/shared/run";
import { Data, Effect, Result, Schema } from "effect"

export const KNOWLEDGE_INTAKE_SYNC_LANES = ["reconcile", "prs", "discord", "attempts"] as const;

export type KnowledgeIntakeLane = (typeof KNOWLEDGE_INTAKE_SYNC_LANES)[number];

export interface RunKnowledgeIntakeInput {
  orchestratorDbPath?: string;
  knowledgeRoot: string;
  checkoutRoot: string;
  reportPath: string;
  /** Short git HEAD for the checkout revision that produced reportPath. */
  expectedHead: string;
  prNumbers: readonly number[];
  /** Root of the past_prs source. The fetch script lives under its commands directory. */
  sourceRoot: string;
  fetch: {
    enabled: boolean;
  };
  /** Ordered subset of the sync lanes. */
  lanes: readonly KnowledgeIntakeLane[];
  dryRun: boolean;
  log: (message: string) => void;
}

// KnowledgeIntakeIngestResult stays a TypeScript type: it uses the imported type ReconcileResult.
export interface KnowledgeIntakeIngestResult {
  reconcile?: ReconcileResult;
  reanchor?: ReanchorSummary;
  prs?: ImportPrsResult;
  discord?: DiscordImportResult;
  attempts?: AttemptsImportResult;
}

// KnowledgeIntakeResult stays a TypeScript type: it uses KnowledgeIntakeIngestResult, which stays a TypeScript type.
export interface KnowledgeIntakeResult {
  fetched_prs: number[];
  skipped_prs: number[];
  repaired_prs?: number[];
  ingest: KnowledgeIntakeIngestResult;
}

export interface KnowledgeIntakeDependencies {
  checkoutHead(checkoutRoot: string): Promise<string>;
  runFetch(command: readonly string[]): Promise<void>;
  prWatermark(store: KnowledgeStore): string | null;
  openStore(options: { knowledgeRoot: string }): KnowledgeStore;
  reconcile(store: KnowledgeStore, options: ReconcileOptions): ReconcileResult;
  reanchor(store: KnowledgeStore, options: { checkoutRoot: string; headRevision: string; dryRun: boolean }): ReanchorSummary;
  prs(store: KnowledgeStore, options: PrImportOptions): ImportPrsResult;
  discord(store: KnowledgeStore, options: DiscordImportOptions): DiscordImportResult;
  attempts(store: KnowledgeStore, options: AttemptsImportOptions): AttemptsImportResult;
}

function defaultOrchestratorDbPath(knowledgeRoot: string): string {
  const gameRoot = dirname(knowledgeRoot);
  const runtimePath = resolve(gameRoot, "runtime/state/orchestrator.sqlite");
  const legacyPath = resolve(gameRoot, "state/orchestrator.sqlite");
  if (existsSync(runtimePath)) return runtimePath;
  if (existsSync(legacyPath)) return legacyPath;
  return runtimePath;
}

const ProcessResult = Schema.Struct({
  exitCode: Schema.mutableKey(Schema.Number),
  stdout: Schema.mutableKey(Schema.String),
  stderr: Schema.mutableKey(Schema.String)
})
type ProcessResult = typeof ProcessResult.Type

/** Knowledge intake was refused: bad lanes, a missing report, a stale checkout, or a failed git or fetch step. */
export class KnowledgeIntakeError extends Data.TaggedError("KnowledgeIntakeError")<{ readonly message: string }> {}

const intakeError = (message: string) => new KnowledgeIntakeError({ message });

const runProcess = (command: readonly string[]): Effect.Effect<ProcessResult, Rejected> => fromPromise(async () => {
  const process = Bun.spawn([...command], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
});

const checkoutHeadEffect = (checkoutRoot: string): Effect.Effect<string, KnowledgeIntakeError | Rejected> => Effect.gen(function* () {
  const result = yield* runProcess(["git", "-C", checkoutRoot, "rev-parse", "--short", "HEAD"]);
  if (result.exitCode !== 0) {
    return yield* intakeError(
      `Knowledge intake could not read checkout HEAD for ${checkoutRoot}: ${result.stderr.trim() || `git exited ${result.exitCode}`}`,
    );
  }
  return result.stdout.trim();
});

const runFetchEffect = (command: readonly string[]): Effect.Effect<void, KnowledgeIntakeError | Rejected> => Effect.gen(function* () {
  const result = yield* runProcess(command);
  if (result.exitCode !== 0) {
    return yield* intakeError(
      `Knowledge intake PR fetch failed with exit ${result.exitCode}: ${result.stderr.trim() || command.join(" ")}`,
    );
  }
});

// The dependency API is Promise-shaped so callers can inject fakes; the defaults run the Effect forms.
const defaultDependencies: KnowledgeIntakeDependencies = {
  checkoutHead: (checkoutRoot) => runPromise(checkoutHeadEffect(checkoutRoot)),
  runFetch: (command) => runPromise(runFetchEffect(command)),
  prWatermark: (store) => getWatermark(store, "pr"),
  openStore: (options) => openKnowledgeStore(options),
  reconcile: (store, options) => reconcileReport(store, options),
  reanchor: (store, options) => reanchorCodeDrift(store, options),
  prs: (store, options) => importPrs(store, options),
  discord: (store, options) => importDiscord(store, options),
  attempts: (store, options) => importAttempts(store, options),
};

const RepairPrMetadata = Schema.Struct({
  number: Schema.mutableKey(Schema.optionalKey(Schema.Unknown)),
  title: Schema.mutableKey(Schema.optionalKey(Schema.Unknown)),
  merge_commit_sha: Schema.mutableKey(Schema.optionalKey(Schema.Unknown))
})
type RepairPrMetadata = typeof RepairPrMetadata.Type

const RepairedChangedFile = Schema.Struct({
  pr: Schema.mutableKey(Schema.Number),
  title: Schema.mutableKey(Schema.String),
  file: Schema.mutableKey(Schema.String),
  added: Schema.mutableKey(Schema.Number),
  deleted: Schema.mutableKey(Schema.Number),
  hunks: Schema.mutableKey(Schema.Number)
})
type RepairedChangedFile = typeof RepairedChangedFile.Type

function archivedPrNumbersAboveWatermark(prsRoot: string, watermark: string | null): number[] {
  if (!existsSync(prsRoot)) return [];
  const parsedWatermark = watermark === null ? -1 : Number(watermark);
  const watermarkNumber = Number.isFinite(parsedWatermark) ? parsedWatermark : -1;
  return readdirSync(prsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^pr-\d+$/.test(entry.name))
    .map((entry) => Number(entry.name.slice(3)))
    .filter((prNumber) => prNumber > watermarkNumber);
}

function countDiffHunksByFile(diff: string): number[] {
  const counts: number[] = [];
  let currentIndex = -1;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      counts.push(0);
      currentIndex += 1;
    } else if (currentIndex >= 0 && line.startsWith("@@ ")) {
      counts[currentIndex] = (counts[currentIndex] ?? 0) + 1;
    }
  }
  return counts;
}

function renamedPath(path: string): string {
  const braceRename = path.replace(/\{[^{}]* => ([^{}]*)\}/g, "$1");
  const renameMarker = " => ";
  const markerIndex = braceRename.lastIndexOf(renameMarker);
  return markerIndex === -1 ? braceRename : braceRename.slice(markerIndex + renameMarker.length);
}

function parseNumstat(
  prNumber: number,
  title: string,
  numstat: string,
  hunksByFile: readonly number[],
): RepairedChangedFile[] {
  const files: RepairedChangedFile[] = [];
  for (const line of numstat.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const fields = line.split("\t");
    if (fields.length < 3) continue;
    const [added, deleted, ...pathFields] = fields;
    files.push({
      pr: prNumber,
      title,
      file: renamedPath(pathFields.join("\t")),
      added: added === "-" ? 0 : Number(added),
      deleted: deleted === "-" ? 0 : Number(deleted),
      hunks: hunksByFile[files.length] ?? 0,
    });
  }
  return files;
}

const repairPrArchives = (options: {
  prsRoot: string;
  checkoutRoot: string;
  prNumbers: readonly number[];
  log: (message: string) => void;
}): Effect.Effect<number[], Rejected> => Effect.gen(function* () {
  const repaired: number[] = [];
  for (const prNumber of options.prNumbers) {
    const prRoot = resolve(options.prsRoot, `pr-${prNumber}`);
    const metadataPath = resolve(prRoot, "raw/pr.json");
    if (!existsSync(metadataPath)) continue;

    const diffPath = resolve(prRoot, "raw/diff.diff");
    const changedFilesPath = resolve(prRoot, "extracted/changed_files.jsonl");
    const needsDiff = !existsSync(diffPath) || (yield* fromSync(() => statSync(diffPath).size)) === 0;
    const needsChangedFiles = !existsSync(changedFilesPath);
    if (!needsDiff && !needsChangedFiles) continue;

    const parsed = yield* Effect.result(fromSync(() => JSON.parse(readFileSync(metadataPath, "utf8")) as RepairPrMetadata));
    if (Result.isFailure(parsed)) {
      const error = parsed.failure.cause;
      const detail = error instanceof Error ? error.message : String(error);
      options.log(`[knowledge-intake] PR #${prNumber} repair skipped: ${detail}`);
      continue;
    }
    const metadata = parsed.success;
    const sha = typeof metadata.merge_commit_sha === "string" ? metadata.merge_commit_sha.trim() : "";
    if (sha === "") continue;

    let commit = yield* runProcess(["git", "-C", options.checkoutRoot, "cat-file", "-e", `${sha}^{commit}`]);
    if (commit.exitCode !== 0) {
      yield* runProcess(["git", "-C", options.checkoutRoot, "fetch", "origin", sha]);
      commit = yield* runProcess(["git", "-C", options.checkoutRoot, "cat-file", "-e", `${sha}^{commit}`]);
    }
    if (commit.exitCode !== 0) {
      options.log(
        `[knowledge-intake] PR #${prNumber} repair skipped: merge commit ${sha} is unavailable locally after git fetch origin`,
      );
      continue;
    }

    const [diff, numstat] = yield* Effect.all([
      runProcess(["git", "-C", options.checkoutRoot, "show", "--format=", "--no-color", sha]),
      runProcess(["git", "-C", options.checkoutRoot, "show", "--format=", "--numstat", "-M", sha]),
    ], { concurrency: 2 });
    if (diff.exitCode !== 0 || numstat.exitCode !== 0) {
      const detail = diff.stderr.trim() || numstat.stderr.trim() || `git show exited ${diff.exitCode || numstat.exitCode}`;
      options.log(`[knowledge-intake] PR #${prNumber} repair skipped: ${detail}`);
      continue;
    }

    const number = typeof metadata.number === "number" ? metadata.number : prNumber;
    const title = typeof metadata.title === "string" ? metadata.title : "";
    const changedFiles = parseNumstat(number, title, numstat.stdout, countDiffHunksByFile(diff.stdout));
    yield* fromSync(() => {
      mkdirSync(resolve(prRoot, "raw"), { recursive: true });
      mkdirSync(resolve(prRoot, "extracted"), { recursive: true });
      writeFileSync(diffPath, diff.stdout);
      const jsonLines = changedFiles.map((file) => JSON.stringify(file)).join("\n");
      writeFileSync(changedFilesPath, jsonLines + (jsonLines === "" ? "" : "\n"));
    });
    repaired.push(prNumber);
  }
  return repaired;
});

const validateLanes = (lanes: readonly KnowledgeIntakeLane[]): Effect.Effect<void, KnowledgeIntakeError> => Effect.suspend(() => {
  let previousIndex = -1;
  for (const lane of lanes) {
    const index = KNOWLEDGE_INTAKE_SYNC_LANES.indexOf(lane);
    if (index <= previousIndex) {
      return Effect.fail(intakeError(
        `Knowledge intake lanes must be a unique ordered subset of ${KNOWLEDGE_INTAKE_SYNC_LANES.join(", ")}`,
      ));
    }
    previousIndex = index;
  }
  return Effect.void;
});

function isArchivedPr(prsRoot: string, prNumber: number): boolean {
  const path = resolve(prsRoot, `pr-${prNumber}`);
  return existsSync(path) && statSync(path).isDirectory();
}

function laneLog(lane: KnowledgeIntakeLane, result: ReconcileResult | PrImportResult | DiscordImportResult | AttemptsImportResult): string {
  if (lane === "reconcile") {
    const reconcile = result as ReconcileResult;
    return `[knowledge-intake] reconcile: report=${reconcile.reportRevision} renames=${reconcile.renames.applied}`;
  }
  const counts = result as PrImportResult | DiscordImportResult | AttemptsImportResult;
  return `[knowledge-intake] ${lane}: inserted=${counts.inserted} skipped=${counts.skipped} tasks_enqueued=${counts.tasksEnqueued}`;
}

/**
 * Fetches missing merged PR archives, then imports the requested V2 sync lanes.
 * `expectedHead` identifies the checkout revision that produced `reportPath`.
 */
export function runKnowledgeIntake(
  input: RunKnowledgeIntakeInput,
  dependencyOverrides: Partial<KnowledgeIntakeDependencies> = {},
): Promise<KnowledgeIntakeResult> {
  return runPromise(runKnowledgeIntakeEffect(input, dependencyOverrides));
}

export const runKnowledgeIntakeEffect = (
  input: RunKnowledgeIntakeInput,
  dependencyOverrides: Partial<KnowledgeIntakeDependencies> = {},
): Effect.Effect<KnowledgeIntakeResult, KnowledgeIntakeError | Rejected> => Effect.gen(function* () {
  const dependencies: KnowledgeIntakeDependencies = { ...defaultDependencies, ...dependencyOverrides };
  yield* validateLanes(input.lanes);
  const knowledgeRoot = resolve(input.knowledgeRoot);
  const checkoutRoot = resolve(input.checkoutRoot);
  const reportPath = resolve(input.reportPath);
  const sourceRoot = resolve(input.sourceRoot);

  if (!existsSync(reportPath)) {
    return yield* intakeError(`Knowledge intake report is missing: ${reportPath}. Rebuild the report for checkout ${checkoutRoot} first.`);
  }
  const actualHead = yield* fromPromise(() => dependencies.checkoutHead(checkoutRoot));
  if (actualHead !== input.expectedHead) {
    return yield* intakeError(
      `Knowledge intake report ${reportPath} was built for ${input.expectedHead}, but checkout ${checkoutRoot} is at ${actualHead}. Rebuild the report first.`,
    );
  }

  const dataRoot = resolve(knowledgeRoot, "sources/code_context/past_prs/data");
  const prsRoot = resolve(dataRoot, "prs");
  const prNumbers = [...new Set(input.prNumbers)].sort((left, right) => left - right);
  const skippedPrs = prNumbers.filter((prNumber) => isArchivedPr(prsRoot, prNumber));
  const missingPrs = prNumbers.filter((prNumber) => !isArchivedPr(prsRoot, prNumber));
  const fetchedPrs = input.fetch.enabled && !input.dryRun ? missingPrs : [];

  if (input.fetch.enabled && missingPrs.length > 0) {
    const command = [
      "python3",
      resolve(sourceRoot, "commands/fetch_recent_pr_dump.py"),
      "--dump-root",
      dataRoot,
      "--postmortem-mode",
      "off",
      "--fetch-jobs",
      "4",
      ...missingPrs.flatMap((prNumber) => ["--pr", String(prNumber)]),
      ...(input.dryRun ? ["--dry-run"] : []),
    ];
    yield* fromPromise(() => dependencies.runFetch(command));
  }

  const temporaryStoreRoot = input.dryRun && !existsSync(knowledgeStorePath(knowledgeRoot))
    ? yield* fromSync(() => mkdtempSync(resolve(tmpdir(), "knowledge-intake-")))
    : undefined;
  const storeRoot = temporaryStoreRoot ?? knowledgeRoot;
  const store = yield* fromSync(() => dependencies.openStore({ knowledgeRoot: storeRoot }));
  const ingest: KnowledgeIntakeIngestResult = {};
  let repairedPrs: number[] = [];

  yield* Effect.gen(function* () {
    if (!input.dryRun && input.lanes.includes("prs")) {
      const repairNumbers = new Set(prNumbers);
      const watermark = yield* fromSync(() => dependencies.prWatermark(store));
      for (const prNumber of yield* fromSync(() => archivedPrNumbersAboveWatermark(prsRoot, watermark))) {
        repairNumbers.add(prNumber);
      }
      repairedPrs = yield* repairPrArchives({
        prsRoot,
        checkoutRoot,
        prNumbers: [...repairNumbers].sort((left, right) => left - right),
        log: input.log,
      });
    }
    for (const lane of input.lanes) {
      if (lane === "reconcile") {
        const result = yield* fromSync(() => dependencies.reconcile(store, {
          reportPath,
          headRevision: input.expectedHead,
          dryRun: input.dryRun,
        }));
        ingest.reconcile = result;
        input.log(laneLog(lane, result));
        // reanchor is drift code (the other port group): reached through its sync API.
        ingest.reanchor = yield* fromSync(() => dependencies.reanchor(store, {
          checkoutRoot,
          headRevision: input.expectedHead,
          dryRun: input.dryRun,
        }));
      } else if (lane === "prs") {
        const result = yield* fromSync(() => dependencies.prs(store, { prsRoot, dryRun: input.dryRun }));
        ingest.prs = result;
        input.log(laneLog(lane, result));
      } else if (lane === "discord") {
        const result = yield* fromSync(() => dependencies.discord(store, {
          rawRoot: resolve(knowledgeRoot, "sources/rag_search/discord_raw/data/raw"),
          channelsConfigPath: resolve(knowledgeRoot, "sources/rag_search/discord_raw/config/channels.json"),
          dryRun: input.dryRun,
        }));
        ingest.discord = result;
        input.log(laneLog(lane, result));
      } else {
        const orchestratorDbPath = input.orchestratorDbPath
          ? resolve(input.orchestratorDbPath)
          : defaultOrchestratorDbPath(knowledgeRoot);
        if (!existsSync(orchestratorDbPath)) {
          input.log(`[knowledge-intake] skipping attempts: input not found: ${orchestratorDbPath}`);
          continue;
        }
        const result = yield* fromSync(() => dependencies.attempts(store, {
          orchestratorDbPath,
          repoRoot: input.checkoutRoot,
          dryRun: input.dryRun,
        }));
        ingest.attempts = result;
        input.log(laneLog(lane, result));
      }
    }
  }).pipe(Effect.ensuring(Effect.sync(() => {
    store.close();
    if (temporaryStoreRoot) rmSync(temporaryStoreRoot, { recursive: true, force: true });
  })));

  return { fetched_prs: fetchedPrs, skipped_prs: skippedPrs, repaired_prs: repairedPrs, ingest };
});
