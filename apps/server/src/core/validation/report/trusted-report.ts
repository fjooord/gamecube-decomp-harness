import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  readRegressionReportEffect,
  type MetricChange,
  type MovedUnit,
  type PrPromotionEvaluation,
  type RegressionReport,
  type RegressionReportSummary,
  type ReportEntry,
} from "@server/core/validation/objdiff/report";
import { Effect, Schema } from "effect"
import { fromSync, reason, runPromise } from "@server/core/shared/run";

export const TrustedReportStatus = Schema.Literals(["ready", "missing", "parse_error"])
export type TrustedReportStatus = typeof TrustedReportStatus.Type

export const TrustedReportCounts = Schema.Struct({
  newMatches: Schema.mutableKey(Schema.Number),
  brokenMatches: Schema.mutableKey(Schema.Number),
  improvements: Schema.mutableKey(Schema.Number),
  fuzzyRegressions: Schema.mutableKey(Schema.Number),
  metricRegressions: Schema.mutableKey(Schema.Number),
  metricProgressions: Schema.mutableKey(Schema.Number),
  movedUnits: Schema.mutableKey(Schema.Number)
})
export type TrustedReportCounts = typeof TrustedReportCounts.Type

export interface TrustedReport {
  status: TrustedReportStatus;
  path: string;
  source: string;
  generatedAt: string | null;
  error?: string;
  counts: TrustedReportCounts;
  measures: RegressionReportSummary | null;
  promotion: PrPromotionEvaluation | null;
  newMatches: ReportEntry[];
  brokenMatches: ReportEntry[];
  improvements: ReportEntry[];
  fuzzyRegressions: ReportEntry[];
  metricRegressions: MetricChange[];
  metricProgressions: MetricChange[];
  movedUnits: MovedUnit[];
}

function emptyCounts(): TrustedReportCounts {
  return {
    newMatches: 0,
    brokenMatches: 0,
    improvements: 0,
    fuzzyRegressions: 0,
    metricRegressions: 0,
    metricProgressions: 0,
    movedUnits: 0,
  };
}

function emptyTrustedReport(path: string, source: string, status: Exclude<TrustedReportStatus, "ready">, error?: string): TrustedReport {
  return {
    status,
    path,
    source,
    generatedAt: null,
    ...(error ? { error } : {}),
    counts: emptyCounts(),
    measures: null,
    promotion: null,
    newMatches: [],
    brokenMatches: [],
    improvements: [],
    fuzzyRegressions: [],
    metricRegressions: [],
    metricProgressions: [],
    movedUnits: [],
  };
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function limitedRows<T>(rows: T[], maxRows: number): T[] {
  return maxRows > 0 ? rows.slice(0, maxRows) : rows;
}

export function trustedReportFromRegressionReport(
  report: RegressionReport,
  path: string,
  source: string,
  generatedAt: string | null,
  maxRows = 100,
): TrustedReport {
  return {
    status: "ready",
    path,
    source,
    generatedAt,
    counts: {
      newMatches: report.newMatches.length,
      brokenMatches: report.brokenMatches.length,
      improvements: report.improvements.length,
      fuzzyRegressions: report.fuzzyRegressions.length,
      metricRegressions: report.regressions.length,
      metricProgressions: report.progressions.length,
      movedUnits: report.movedUnits.length,
    },
    measures: report.summary,
    promotion: report.promotion,
    newMatches: limitedRows(report.newMatches, maxRows),
    brokenMatches: limitedRows(report.brokenMatches, maxRows),
    improvements: limitedRows(report.improvements, maxRows),
    fuzzyRegressions: limitedRows(report.fuzzyRegressions, maxRows),
    metricRegressions: limitedRows(report.regressions, maxRows),
    metricProgressions: limitedRows(report.progressions, maxRows),
    movedUnits: limitedRows(report.movedUnits, maxRows),
  };
}

export const loadTrustedReportFileEffect = (path: string, source: string, maxRows = 100): Effect.Effect<TrustedReport> =>
  Effect.suspend(() => {
    if (!existsSync(path)) return Effect.succeed(emptyTrustedReport(path, source, "missing"));
    return Effect.gen(function* () {
      const report = yield* readRegressionReportEffect(path, "Current local report", maxRows);
      const mtime = yield* fromSync(() => statSync(path).mtime.toISOString());
      return trustedReportFromRegressionReport(report, path, source, mtime, maxRows);
    }).pipe(
      Effect.catchCause((cause) => Effect.succeed(emptyTrustedReport(path, source, "parse_error", errorText(reason(cause))))),
    );
  });

export function loadTrustedReportFile(path: string, source: string, maxRows = 100): Promise<TrustedReport> {
  return runPromise(loadTrustedReportFileEffect(path, source, maxRows));
}

export const loadTrustedReportEffect = (repoRoot: string, maxRows = 100): Effect.Effect<TrustedReport> =>
  loadTrustedReportFileEffect(resolve(repoRoot, "build/GALE01/report_changes.json"), "build/GALE01/report_changes.json", maxRows);

export function loadTrustedReport(repoRoot: string, maxRows = 100): Promise<TrustedReport> {
  return runPromise(loadTrustedReportEffect(repoRoot, maxRows));
}
