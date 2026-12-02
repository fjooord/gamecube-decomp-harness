import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  readRegressionReport,
  type MetricChange,
  type MovedUnit,
  type PrPromotionEvaluation,
  type RegressionReport,
  type RegressionReportSummary,
  type ReportEntry,
} from "@server/core/validation/objdiff/report";
import { Schema } from "effect"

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

// TODO(port:S-STRUCT) TrustedReport stays a TypeScript type: it uses the imported type RegressionReportSummary.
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

// TODO(port:A-FN): loadTrustedReportFile: it awaits or throws inside `try`, and a failed `yield*` never reaches `catch` or `finally`
export async function loadTrustedReportFile(path: string, source: string, maxRows = 100): Promise<TrustedReport> {
  if (!existsSync(path)) return emptyTrustedReport(path, source, "missing");

  try {
    const report = await readRegressionReport(path, "Current local report", maxRows);
    const mtime = statSync(path).mtime.toISOString();
    return trustedReportFromRegressionReport(report, path, source, mtime, maxRows);
  } catch (error) {
    return emptyTrustedReport(path, source, "parse_error", errorText(error));
  }
}

// TODO(port:A-FN): loadTrustedReport: it returns `loadTrustedReportFile(resolve(repoRoot, "buil...`, which may be a Promise
export async function loadTrustedReport(repoRoot: string, maxRows = 100): Promise<TrustedReport> {
  return loadTrustedReportFile(resolve(repoRoot, "build/GALE01/report_changes.json"), "build/GALE01/report_changes.json", maxRows);
}
