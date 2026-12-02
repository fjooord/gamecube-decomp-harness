import { executeBuildTaskEffect, remoteBuildsEnabledEffect } from "../build/execution.js";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  gameBuildLayout,
  type GameBuildLayout,
  type GameBuildValidation,
} from "@server/core/game-registry/build-layout.js";
import { runCommand } from "@server/infrastructure/shell";
import { runCommandEffect } from "@server/infrastructure/shell/run-command.js";
import { Effect, Schema, Semaphore } from "effect"
import { fromPromise, fromSync, type Rejected, runPromise, tryCatch } from "@server/core/shared/run";

export const UnitMatchSnapshot = Schema.Struct({
  sourcePath: Schema.mutableKey(Schema.String),
  objectPath: Schema.mutableKey(Schema.String),
  functions: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ name: Schema.mutableKey(Schema.String), fuzzyMatchPercent: Schema.mutableKey(Schema.Number), size: Schema.mutableKey(Schema.Number) })))),
  sections: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ name: Schema.mutableKey(Schema.String), fuzzyMatchPercent: Schema.mutableKey(Schema.Number) }))))
})
export type UnitMatchSnapshot = typeof UnitMatchSnapshot.Type

export const RepairCheckResult = Schema.Struct({
  ok: Schema.mutableKey(Schema.Boolean),
  buildOk: Schema.mutableKey(Schema.Boolean),
  buildLog: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  exactRegressions: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ name: Schema.mutableKey(Schema.String), before: Schema.mutableKey(Schema.Number), after: Schema.mutableKey(Schema.Number) })))),
  sectionRegressions: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ name: Schema.mutableKey(Schema.String), before: Schema.mutableKey(Schema.Number), after: Schema.mutableKey(Schema.Number) }))))
})
export type RepairCheckResult = typeof RepairCheckResult.Type

export const ObjdiffUnitPresence = Schema.Literals(["present", "absent", "unavailable"])
export type ObjdiffUnitPresence = typeof ObjdiffUnitPresence.Type

const JsonRecord = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonRecord = typeof JsonRecord.Type
type RepairCommandRunner = typeof runCommand;
type LayoutOrValidation = GameBuildLayout | GameBuildValidation | null;

/** One Ninja run at a time per checkout (resolved path), in this process. */
const ninjaLocks = new Map<string, Semaphore.Semaphore>();

function ninjaLock(repoRoot: string): Semaphore.Semaphore {
  const key = resolve(repoRoot);
  const existing = ninjaLocks.get(key);
  if (existing) return existing;
  const lock = Semaphore.makeUnsafe(1);
  ninjaLocks.set(key, lock);
  return lock;
}

export const withNinjaLockEffect = <A, E, R>(repoRoot: string, work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  ninjaLock(repoRoot).withPermits(1)(work);

export function withNinjaLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  return runPromise(withNinjaLockEffect(repoRoot, fromPromise(fn)));
}

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function normalizeRepoPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function combinedLog(stdout: string, stderr: string): string {
  return [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");
}

function resolveBuildLayout(layoutOrValidation?: LayoutOrValidation): GameBuildLayout {
  if (layoutOrValidation && "objectPathForSource" in layoutOrValidation) return layoutOrValidation;
  return gameBuildLayout(layoutOrValidation);
}

export function objectPathForSource(sourcePath: string, layoutOrValidation?: LayoutOrValidation): string {
  return resolveBuildLayout(layoutOrValidation).objectPathForSource(sourcePath);
}

export interface BuildObjectForSourceOptions {
  repoRoot: string;
  sourcePath: string;
  timeoutMs?: number;
  commandRunner?: RepairCommandRunner;
  validation?: GameBuildValidation | null;
  layout?: GameBuildLayout;
}

/** The validation a remote build task gets: a layout travels as its report path (a layout holds functions). */
function remoteValidation(opts: { validation?: GameBuildValidation | null; layout?: GameBuildLayout }): GameBuildValidation | null | undefined {
  return opts.layout ? { reportPath: `${opts.layout.buildDir}/report.json` } : opts.validation;
}


export const buildObjectForSourceEffect = Effect.fn("buildObjectForSource")(function* (
  opts: BuildObjectForSourceOptions,
) {
  if (!opts.commandRunner && (yield* remoteBuildsEnabledEffect)) {
    return yield* executeBuildTaskEffect<{ ok: boolean; log: string }>(opts.repoRoot, { kind: "object", input: { ...opts, layout: undefined, validation: remoteValidation(opts) } });
  }
  const commandRunner = opts.commandRunner;
  const command = ["ninja", objectPathForSource(opts.sourcePath, opts.layout ?? opts.validation)];
  const run = commandRunner
    ? fromPromise(() => commandRunner(opts.repoRoot, command, { timeoutMs: opts.timeoutMs }))
    : runCommandEffect(opts.repoRoot, command, { timeoutMs: opts.timeoutMs });
  return yield* tryCatch(
    withNinjaLockEffect(opts.repoRoot, run).pipe(Effect.map((result) => ({
      ok: result.exitCode === 0,
      log: combinedLog(result.stdout, result.stderr),
    }))),
    (error) => Effect.succeed({
      ok: false,
      log: error instanceof Error ? error.stack ?? error.message : String(error),
    }),
  );
});

export function buildObjectForSource(opts: BuildObjectForSourceOptions): Promise<{ ok: boolean; log: string }> {
  return runPromise(buildObjectForSourceEffect(opts));
}

function sourcePathOfUnit(unit: JsonRecord): string {
  const metadata = asRecord(unit.metadata);
  return typeof metadata?.source_path === "string" ? normalizeRepoPath(metadata.source_path) : "";
}

function pathOfUnit(unit: JsonRecord, key: "base_path" | "target_path"): string {
  const value = unit[key];
  return typeof value === "string" ? normalizeRepoPath(value) : "";
}

function selectUnit(config: JsonRecord, sourcePath: string, layoutOrValidation?: LayoutOrValidation): JsonRecord | null {
  if (!Array.isArray(config.units)) return null;
  const normalizedSource = normalizeRepoPath(sourcePath);
  const objectPath = objectPathForSource(normalizedSource, layoutOrValidation);
  for (const value of config.units) {
    const unit = asRecord(value);
    if (!unit) continue;
    if (sourcePathOfUnit(unit) === normalizedSource || pathOfUnit(unit, "base_path") === objectPath) return unit;
  }
  return null;
}

/** A JSON file's parsed value; an unreadable file or bad JSON fails with Rejected. */
const readJsonFile = (path: string): Effect.Effect<unknown, Rejected> =>
  fromPromise(() => readFile(path, "utf8")).pipe(Effect.flatMap((text) => fromSync((): unknown => JSON.parse(text))));

export interface ObjdiffUnitPresenceOptions {
  repoRoot: string;
  sourcePath: string;
  validation?: GameBuildValidation | null;
  layout?: GameBuildLayout;
}

export const objdiffUnitPresenceEffect = (opts: ObjdiffUnitPresenceOptions): Effect.Effect<ObjdiffUnitPresence> =>
  tryCatch(
    readJsonFile(resolve(opts.repoRoot, "objdiff.json")).pipe(Effect.map((value): ObjdiffUnitPresence => {
      const config = asRecord(value);
      if (!config || !Array.isArray(config.units)) return "unavailable";
      return selectUnit(config, opts.sourcePath, opts.layout ?? opts.validation) ? "present" : "absent";
    })),
    () => Effect.succeed<ObjdiffUnitPresence>("unavailable"),
  );

export function objdiffUnitPresence(opts: ObjdiffUnitPresenceOptions): Promise<ObjdiffUnitPresence> {
  return runPromise(objdiffUnitPresenceEffect(opts));
}

function absoluteObjectPath(repoRoot: string, value: unknown): unknown {
  if (typeof value !== "string" || !value) return value;
  return isAbsolute(value) ? value : resolve(repoRoot, value);
}

function scopedObjdiffConfig(config: JsonRecord, unit: JsonRecord, repoRoot: string): JsonRecord {
  const { custom_make: _customMake, ...rest } = config;
  return {
    ...rest,
    build_target: false,
    watch_patterns: [],
    units: [
      {
        ...unit,
        target_path: absoluteObjectPath(repoRoot, unit.target_path),
        base_path: absoluteObjectPath(repoRoot, unit.base_path),
      },
    ],
  };
}

function reportConfigArgs(ninja: string): string[] {
  const line = ninja.match(/^objdiff_report_args\s*=\s*(.+)$/m);
  const tokens = line?.[1] ? line[1].trim().split(/\s+/).filter(Boolean) : [];
  const args: string[] = [];
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    const value = tokens[index + 1];
    if ((tokens[index] === "--config" || tokens[index] === "-c") && value !== undefined) {
      args.push("--config", value);
      index += 1;
    }
  }
  return args;
}

const objdiffReportConfigArgs = (repoRoot: string): Effect.Effect<string[]> =>
  tryCatch(
    fromPromise(() => readFile(resolve(repoRoot, "build.ninja"), "utf8")).pipe(Effect.map(reportConfigArgs)),
    () => Effect.succeed<string[]>([]),
  );

function rowsFromReport(unit: JsonRecord): Pick<UnitMatchSnapshot, "functions" | "sections"> {
  const functions: UnitMatchSnapshot["functions"] = [];
  const sections: UnitMatchSnapshot["sections"] = [];

  for (const value of Array.isArray(unit.functions) ? unit.functions : []) {
    const row = asRecord(value);
    const score = finiteNumber(row?.fuzzy_match_percent);
    const size = finiteNumber(row?.size);
    if (!row || typeof row.name !== "string" || score === null || size === null) continue;
    functions.push({ name: row.name, fuzzyMatchPercent: score, size });
  }

  for (const value of Array.isArray(unit.sections) ? unit.sections : []) {
    const row = asRecord(value);
    const score = finiteNumber(row?.fuzzy_match_percent);
    if (!row || typeof row.name !== "string" || score === null) continue;
    sections.push({ name: row.name, fuzzyMatchPercent: score });
  }

  return { functions, sections };
}

export interface CaptureUnitMatchSnapshotOptions {
  repoRoot: string;
  sourcePath: string;
  timeoutMs?: number;
  validation?: GameBuildValidation | null;
  layout?: GameBuildLayout;
}

export const captureUnitMatchSnapshotEffect = Effect.fn("captureUnitMatchSnapshot")(function* (
  opts: CaptureUnitMatchSnapshotOptions,
): Effect.fn.Return<UnitMatchSnapshot | null, Effect.Error<ReturnType<typeof buildObjectForSourceEffect>>> {
  if (yield* remoteBuildsEnabledEffect) {
    return yield* executeBuildTaskEffect<UnitMatchSnapshot | null>(opts.repoRoot, { kind: "unit-snapshot", input: { ...opts, layout: undefined, validation: remoteValidation(opts) } });
  }
  const build = yield* buildObjectForSourceEffect(opts);
  if (!build.ok) return null;

  const snapshot = Effect.gen(function* () {
    const config = asRecord(yield* readJsonFile(resolve(opts.repoRoot, "objdiff.json")));
    if (!config) return null;
    const unit = selectUnit(config, opts.sourcePath, opts.layout ?? opts.validation);
    if (!unit) return null;
    return yield* Effect.acquireUseRelease(
      fromPromise(() => mkdtemp(join(tmpdir(), "qa-repair-objdiff-"))),
      (tempRoot) => Effect.gen(function* () {
        const reportPath = resolve(tempRoot, "report.json");
        yield* fromPromise(() => writeFile(resolve(tempRoot, "objdiff.json"), `${JSON.stringify(scopedObjdiffConfig(config, unit, opts.repoRoot), null, 2)}\n`));

        const localCli = resolve(opts.repoRoot, "build/tools/objdiff-cli");
        const cli = existsSync(localCli) ? localCli : "objdiff-cli";
        const command = [
          cli,
          "report",
          "generate",
          "--project",
          tempRoot,
          "--output",
          reportPath,
          "--format",
          "json",
          ...(yield* objdiffReportConfigArgs(opts.repoRoot)),
        ];
        const result = yield* runCommandEffect(opts.repoRoot, command, { timeoutMs: opts.timeoutMs });
        if (result.exitCode !== 0 || !existsSync(reportPath)) return null;

        const report = asRecord(yield* readJsonFile(reportPath));
        const reportUnit = report && Array.isArray(report.units) ? asRecord(report.units[0]) : null;
        if (!reportUnit) return null;
        const captured: UnitMatchSnapshot = {
          sourcePath: normalizeRepoPath(opts.sourcePath),
          objectPath: objectPathForSource(opts.sourcePath, opts.layout ?? opts.validation),
          ...rowsFromReport(reportUnit),
        };
        return captured;
      }),
      (tempRoot) => Effect.promise(() => rm(tempRoot, { recursive: true, force: true })),
    );
  });
  return yield* tryCatch(snapshot, () => Effect.succeed(null));
});

export function captureUnitMatchSnapshot(opts: CaptureUnitMatchSnapshotOptions): Promise<UnitMatchSnapshot | null> {
  return runPromise(captureUnitMatchSnapshotEffect(opts));
}

function regressionRows(
  before: Array<{ name: string; fuzzyMatchPercent: number }>,
  after: Array<{ name: string; fuzzyMatchPercent: number }>,
): Array<{ name: string; before: number; after: number }> {
  const afterByName = new Map(after.map((row) => [row.name, row.fuzzyMatchPercent]));
  const regressions: Array<{ name: string; before: number; after: number }> = [];
  for (const row of before) {
    if (row.fuzzyMatchPercent !== 100) continue;
    const afterScore = afterByName.get(row.name) ?? 0;
    if (afterScore < 100) regressions.push({ name: row.name, before: row.fuzzyMatchPercent, after: afterScore });
  }
  return regressions;
}

export function compareUnitMatchSnapshots(before: UnitMatchSnapshot, after: UnitMatchSnapshot): RepairCheckResult {
  const exactRegressions = regressionRows(before.functions, after.functions);
  const sectionRegressions = regressionRows(before.sections, after.sections);
  return {
    ok: exactRegressions.length === 0 && sectionRegressions.length === 0,
    buildOk: true,
    exactRegressions,
    sectionRegressions,
  };
}
