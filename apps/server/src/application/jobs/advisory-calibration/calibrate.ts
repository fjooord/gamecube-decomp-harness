// `calibrate --engine live|replay|fake [--dry-run] [--write]` (plan §6.9).
// Scores each labelled item with a justification (one decision on the same
// state and question the adjudication core asks), selects thresholds on the
// selection split, evaluates them once on held-out groups, and reports the
// Clopper–Pearson bound and the qualification level.
// - `replay` reads committed probabilities (`runs/<model>/<iso>.jsonl`) and
//   constructs no model client; `fake` runs the kernel's fake classifier,
//   answering each item's `fixture_p`; `live` runs the production node kernel.
// - `--dry-run` prints the report JSON and writes nothing; otherwise the
//   scored run (live/fake) and `reports/<iso>.{json,md}` are written; `--write`
//   also records the result in the adjudication config, keeping every other
//   model's entry, and never raises `maxFalseAcceptUpper`.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  ADVISORY_ADJUDICATION_CONFIG_PATH,
  ENFORCEMENT_MIN_HELDOUT_NEGATIVE_GROUPS,
  ENFORCEMENT_MIN_HELDOUT_POSITIVE_GROUPS,
  parseAdvisoryAdjudicationConfigEffect,
  readAdvisoryAdjudicationConfigEffect,
  type AdvisoryThresholds,
} from "@server/core/agent-catalog/agents/running/worker/advisory-adjudication/config.js";
import { JUSTIFIED_QUESTION_ID, justifiedQuestions } from "@server/core/agent-catalog/agents/running/worker/advisory-adjudication/question.js";
import { buildAdvisoryState } from "@server/core/agent-catalog/agents/running/worker/advisory-adjudication/state.js";
import type { QaScanFinding } from "@server/core/validation/qa/scan-diff.js";

import { invariant } from "@server/core/shared/invariant";
import { fromPromise, fromSync, runPromise, runSync, type Rejected } from "@server/core/shared/run";
import { Data, Effect } from "effect";
import {
  assertKnownFlagsEffect,
  engineFlagEffect,
  integerFlagEffect,
  numberFlagEffect,
  stringFlagEffect,
  switchFlag,
  type CalibrationArgs,
} from "./args.js";
import { evaluateHeldout, qualify, selectThresholds, type EvaluationItem, type HeldoutResult, type SelectionResult } from "./evaluate.js";
import { openCalibrationKernelEffect, seededParentIds, tryFinally } from "./kernels.js";
import { renderCalibrationReport } from "./report.js";
import { decisionRequestId } from "./request-ids.js";
import { computeGroups } from "./groups.js";
import { splitHash } from "./split.js";
import {
  canonicalJson,
  DEFAULT_CALIBRATION_DIR,
  effectiveHumanLabels,
  justificationOf,
  loadDatasetEffect,
  readJsonlEffect,
  sha256Hex,
  writeJson,
  writeJsonl,
  type CalibrationDataset,
} from "./store.js";
import type { CalibrationEngine, CalibrationItem, HumanLabel, ProbabilityRow, SplitFile } from "./types.js";

// CalibrationReport stays a TypeScript type: it uses the imported type CalibrationEngine.
export interface CalibrationReport {
  schema: "advisory_calibration_report_v1";
  model: string;
  engine: CalibrationEngine;
  maxFalseAcceptUpper: number;
  labelSetHash: string | null;
  splitHash: string | null;
  items: {
    total: number;
    evaluated: number;
    excluded: {
      /** No justification: the adjudication rejects these without a decision. */
      noJustification: number;
      unsplit: number;
      unlabelled: number;
      /** Synthetic items in held-out groups: never evaluated, never used for selection. */
      syntheticHeldout: number;
      unscored: number;
      /** The decision abstained for an engine error or refusal. */
      engineError: number;
      /** Scored by a model other than `model`: thresholds are keyed by the serving model. */
      servedModelMismatch: number;
    };
  };
  selection: SelectionResult;
  heldout: HeldoutResult;
  qualification: "exploratory" | "enforcement-qualified";
  qualificationReasons: string[];
}

// Scorable stays a TypeScript type: it uses the imported type CalibrationItem.
/** An item that passed every filter except scoring. */
interface Scorable {
  item: CalibrationItem;
  justification: string;
  group: string;
  side: "selection" | "heldout";
  label: HumanLabel;
  labelSource: "human" | "synthetic-quality";
}

type Excluded = CalibrationReport["items"]["excluded"];

function emptyExcluded(): Excluded {
  return { noJustification: 0, unsplit: 0, unlabelled: 0, syntheticHeldout: 0, unscored: 0, engineError: 0, servedModelMismatch: 0 };
}

/** Items eligible for scoring, in id order; every exclusion is counted. */
export function scorableItems(dataset: CalibrationDataset, excluded: Excluded): Scorable[] {
  const humanLabels = effectiveHumanLabels(dataset.labels);
  const out: Scorable[] = [];
  for (const item of [...dataset.items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const justification = justificationOf(item, dataset.extractions);
    if (justification === null) {
      excluded.noJustification += 1;
      continue;
    }
    const group = dataset.split?.items[item.id];
    const side = group === undefined ? undefined : dataset.split?.components[group];
    if (group === undefined || side === undefined) {
      excluded.unsplit += 1;
      continue;
    }
    if (side === "heldout" && item.synthetic) {
      excluded.syntheticHeldout += 1;
      continue;
    }
    const human = humanLabels.get(item.id);
    const label: HumanLabel | undefined =
      human ?? (item.synthetic && item.quality ? (item.quality === "good" ? "justified" : "unjustified") : undefined);
    if (label === undefined) {
      excluded.unlabelled += 1;
      continue;
    }
    out.push({ item, justification, group, side, label, labelSource: human ? "human" : "synthetic-quality" });
  }
  return out;
}

/**
 * Why split.json no longer matches the items (empty when current): items it
 * has not assigned, or merged groups that changed since the split (two saved
 * groups now joined, e.g. by an item bridging selection and held-out, or one
 * saved group now apart). Evaluating such a split would treat correlated
 * evidence as independent, so calibrate refuses it.
 */
export function staleSplitReasons(items: readonly CalibrationItem[], split: SplitFile): string[] {
  const reasons: string[] = [];
  const missing = items.filter((item) => split.items[item.id] === undefined).length;
  if (missing > 0) reasons.push(`${missing} item(s) are not in split.json`);
  const { itemGroup } = computeGroups(items);
  const savedPerCurrent = new Map<string, Set<string>>();
  const currentPerSaved = new Map<string, Set<string>>();
  let unassigned = 0;
  for (const item of items) {
    const saved = split.items[item.id];
    if (saved === undefined) continue;
    if (split.components[saved] === undefined) unassigned += 1;
    const current = itemGroup.get(item.id)!;
    savedPerCurrent.set(current, (savedPerCurrent.get(current) ?? new Set()).add(saved));
    currentPerSaved.set(saved, (currentPerSaved.get(saved) ?? new Set()).add(current));
  }
  const merged = [...savedPerCurrent.values()].filter((saved) => saved.size > 1).length;
  const separated = [...currentPerSaved.values()].filter((current) => current.size > 1).length;
  if (merged > 0) reasons.push(`${merged} group(s) now join saved groups that were split apart`);
  if (separated > 0) reasons.push(`${separated} saved group(s) no longer hold together`);
  if (unassigned > 0) reasons.push(`${unassigned} item(s) belong to groups without a side`);
  return reasons;
}

/**
 * Groups (selection and held-out) whose human labels disagree, over every
 * real (non-synthetic) labelled member, before any member is dropped for a
 * missing justification, a missing or failed score, or a served-model
 * mismatch. A synthetic item's label never makes a conflict.
 */
export function labelConflicts(dataset: CalibrationDataset): Set<string> {
  const split = dataset.split;
  const labels = new Map<string, Set<HumanLabel>>();
  if (!split) return new Set();
  for (const [id, label] of effectiveHumanLabels(dataset.labels)) {
    const item = dataset.byId.get(id);
    const group = split.items[id];
    if (!item || item.synthetic || group === undefined) continue;
    labels.set(group, (labels.get(group) ?? new Set()).add(label));
  }
  return new Set([...labels].filter(([, set]) => set.size > 1).map(([group]) => group));
}

/** sha256 over the effective human labels of every item, sorted by id. */
export function labelSetHash(dataset: CalibrationDataset): string | null {
  const labels = [...effectiveHumanLabels(dataset.labels)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return labels.length === 0 ? null : sha256Hex(canonicalJson(labels));
}

export function buildCalibrationReport(input: {
  dataset: CalibrationDataset;
  scorable: readonly Scorable[];
  excluded: Excluded;
  probabilities: ReadonlyMap<string, ProbabilityRow>;
  model: string;
  engine: CalibrationEngine;
  maxFalseAcceptUpper: number;
}): CalibrationReport {
  const excluded = { ...input.excluded };
  const evaluated: EvaluationItem[] = [];
  for (const entry of input.scorable) {
    const row = input.probabilities.get(entry.item.id);
    if (!row) {
      excluded.unscored += 1;
      continue;
    }
    if (row.probability === null) {
      excluded.engineError += 1;
      continue;
    }
    // In-process, the fake classifier stands in for the model; a recorded run must have been served by it.
    if (input.engine !== "fake" && row.served_model !== input.model) {
      excluded.servedModelMismatch += 1;
      continue;
    }
    evaluated.push({
      id: entry.item.id,
      group: entry.group,
      side: entry.side,
      synthetic: entry.item.synthetic,
      label: entry.label,
      labelSource: entry.labelSource,
      probability: row.probability,
    });
  }
  // A group whose labels disagree is not evidence either way: out of both stages, listed in each.
  const conflicts = labelConflicts(input.dataset);
  const sideOf = (group: string) => input.dataset.split?.components[group];
  const selection = selectThresholds(
    evaluated.filter((item) => item.side === "selection" && !conflicts.has(item.group)),
    [...conflicts].filter((group) => sideOf(group) === "selection").sort(),
  );
  const heldout = evaluateHeldout(
    evaluated.filter((item) => item.side === "heldout"),
    selection.thresholds,
    new Set([...conflicts].filter((group) => sideOf(group) === "heldout")),
  );
  const hashes = { labelSetHash: labelSetHash(input.dataset), splitHash: input.dataset.split ? splitHash(input.dataset.split) : null };
  const { qualification, reasons } = qualify(
    selection,
    heldout,
    {
      minNegativeGroups: ENFORCEMENT_MIN_HELDOUT_NEGATIVE_GROUPS,
      minPositiveGroups: ENFORCEMENT_MIN_HELDOUT_POSITIVE_GROUPS,
      maxFalseAcceptUpper: input.maxFalseAcceptUpper,
    },
    hashes,
  );
  return {
    schema: "advisory_calibration_report_v1",
    model: input.model,
    engine: input.engine,
    maxFalseAcceptUpper: input.maxFalseAcceptUpper,
    labelSetHash: hashes.labelSetHash,
    splitHash: hashes.splitHash,
    items: { total: input.dataset.items.length, evaluated: evaluated.length, excluded },
    selection,
    heldout,
    qualification,
    qualificationReasons: reasons,
  };
}

/** `runs/<model>/<name>.jsonl`, the lexicographically last unless `--run` names one. */
/** A calibration cannot run or be recorded: a bad flag combination, a stale split, no recorded run, or no feasible thresholds. */
export class CalibrateError extends Data.TaggedError("CalibrateError")<{ readonly message: string }> {}

const calibrateError = (message: string) => new CalibrateError({ message });

export function replayRunPath(runsDir: string, model: string, explicit?: string): string {
  return runSync(replayRunPathEffect(runsDir, model, explicit));
}

export const replayRunPathEffect = (runsDir: string, model: string, explicit?: string): Effect.Effect<string, CalibrateError | Rejected> => Effect.gen(function* () {
  if (explicit) return resolve(explicit);
  const dir = join(runsDir, ...model.split("/"));
  const files = existsSync(dir) ? yield* fromSync(() => readdirSync(dir).filter((name) => name.endsWith(".jsonl")).sort()) : [];
  const last = files.at(-1);
  if (last === undefined) return yield* calibrateError(`advisory-calibration calibrate: no recorded run for ${model} under ${dir}`);
  return join(dir, last);
});

export function readProbabilityRows(path: string): Map<string, ProbabilityRow> {
  return runSync(readProbabilityRowsEffect(path));
}

export const readProbabilityRowsEffect = (path: string) => Effect.gen(function* () {
  const rows = new Map<string, ProbabilityRow>();
  for (const row of yield* readJsonlEffect<ProbabilityRow>(path)) rows.set(row.id, row);
  return rows;
});

export function isoStamp(date = new Date()): string {
  return date.toISOString().replaceAll(":", "-").replace(/\.\d+Z$/, "Z");
}

export interface ScoreWithKernelOptions {
  engine: "live" | "fake";
  model: string;
  thresholds: Pick<AdvisoryThresholds, "passAt" | "failAt">;
  /** The dataset directory: with the engine, it fixes the parent, so a repeat run into the same --db replays. */
  datasetDir: string;
  dbPath?: string;
  print: (line: string) => void;
}

/** Scores items through a kernel: one decision per item on the adjudication's state and question. */
const scoreWithKernel = (scorable: readonly Scorable[], opts: ScoreWithKernelOptions) => Effect.gen(function* () {
  const fixtureP = new Map(scorable.map((entry) => [entry.item.id, entry.item.fixture_p]));
  let current: string | null = null;
  const handle = yield* openCalibrationKernelEffect({
    engine: opts.engine,
    label: "calibrate",
    ...(opts.dbPath !== undefined && { dbPath: opts.dbPath }),
    parent: seededParentIds("calibrate", `${resolve(opts.datasetDir)}\n${opts.engine}`),
    fake: { probability: () => fixtureP.get(current ?? "") ?? 0.5 },
  });
  const questions = justifiedQuestions(opts.thresholds);
  const rows: ProbabilityRow[] = [];
  let failed = true;
  yield* tryFinally(
    Effect.gen(function* () {
      for (const entry of scorable) {
        if (opts.engine === "fake" && typeof entry.item.fixture_p !== "number") continue;
        current = entry.item.id;
        const state = buildAdvisoryState({
          finding: entry.item.finding as QaScanFinding,
          hunk: entry.item.hunk,
          justification: entry.justification,
          facts: entry.item.code_facts,
        });
        const name = `JudgeAdvisory:${entry.item.id}`;
        const outcome = yield* fromPromise(() => handle.kernel.decide(name, state, {
          questions,
          model: opts.model,
          parentRunId: handle.parentRunId,
          trigger: "judge",
          requestId: decisionRequestId({ engine: opts.engine, parentRunId: handle.parentRunId, model: opts.model, itemId: entry.item.id, name, state, questions }),
        }));
        const answer = outcome.answers[JUSTIFIED_QUESTION_ID];
        invariant(answer, "a decision answers every question it was asked");
        const probability = answer.probability;
        const answered = typeof probability === "number" && answer.abstainReason !== "engine-error" && answer.abstainReason !== "refusal";
        rows.push({
          id: entry.item.id,
          probability: answered ? probability : null,
          served_model: outcome.model,
          ...(answer.abstainReason !== undefined && !answered && { abstain_reason: answer.abstainReason }),
        });
      }
      if (opts.engine === "live") yield* fromSync(() => opts.print(`calibrate: ${rows.length} decisions traced in ${handle.dbPath}`));
      failed = false;
    }),
    Effect.suspend(() => fromPromise(() => handle.close(failed ? "error" : "done"))),
  );
  return rows;
});

/** Records one calibration in the config: only `thresholds[model]` changes; `maxFalseAcceptUpper` is never raised. */
export function applyCalibrationToConfig(rawConfig: unknown, report: CalibrationReport, calibratedAt: string): Record<string, unknown> {
  return runSync(applyCalibrationToConfigEffect(rawConfig, report, calibratedAt));
}

export const applyCalibrationToConfigEffect = (rawConfig: unknown, report: CalibrationReport, calibratedAt: string) => Effect.gen(function* () {
  const current = yield* parseAdvisoryAdjudicationConfigEffect(rawConfig);
  if (report.selection.thresholds === null) return yield* calibrateError("advisory-calibration calibrate: no feasible thresholds; nothing written");
  if (report.maxFalseAcceptUpper > current.maxFalseAcceptUpper) {
    return yield* calibrateError("advisory-calibration calibrate: the report's maxFalseAcceptUpper exceeds the config's; the tool never raises it");
  }
  const heldout = report.heldout;
  const entry: AdvisoryThresholds = {
    passAt: report.selection.thresholds.passAt,
    failAt: report.selection.thresholds.failAt,
    qualification: report.qualification,
    ...(report.labelSetHash !== null && { labelSetHash: report.labelSetHash }),
    ...(report.splitHash !== null && { splitHash: report.splitHash }),
    heldout: {
      negatives: heldout.negativeGroups,
      positives: heldout.positiveGroups,
      falseAccepts: heldout.falseAccepts ?? 0,
      upper95: heldout.upper95 ?? 1,
    },
    calibratedAt,
  };
  const raw = rawConfig as Record<string, unknown>;
  const next = {
    ...raw,
    // Kept as configured: the owner may lower it; the tool never raises it.
    maxFalseAcceptUpper: current.maxFalseAcceptUpper,
    thresholds: { ...(raw.thresholds as Record<string, unknown>), [report.model]: entry },
  };
  yield* parseAdvisoryAdjudicationConfigEffect(next, "calibrated config");
  const config: Record<string, unknown> = next;
  return config;
});

export function calibrateCommand(args: CalibrationArgs, print: (line: string) => void = console.log): Promise<CalibrationReport> {
  return runPromise(calibrateCommandEffect(args, print));
}

export const calibrateCommandEffect = (args: CalibrationArgs, print: (line: string) => void = console.log) => Effect.gen(function* () {
  yield* assertKnownFlagsEffect(args, ["--engine", "--dir", "--dry-run", "--write", "--config", "--model", "--run", "--limit", "--db", "--max-false-accept-upper"]);
  const engine = yield* engineFlagEffect(args);
  const dryRun = switchFlag(args, "--dry-run");
  const write = switchFlag(args, "--write");
  if (dryRun && write) return yield* calibrateError("advisory-calibration calibrate: --dry-run and --write are exclusive");
  if (write && engine === "fake") return yield* calibrateError("advisory-calibration calibrate: --write needs --engine live or replay (a fake calibration is never recorded)");
  if (write && args.flags.has("--limit")) return yield* calibrateError("advisory-calibration calibrate: --write records complete calibrations only; drop --limit");
  const configPath = (yield* stringFlagEffect(args, "--config")) ?? ADVISORY_ADJUDICATION_CONFIG_PATH;
  const config = yield* readAdvisoryAdjudicationConfigEffect(configPath);
  const model = (yield* stringFlagEffect(args, "--model")) ?? config.model;
  const requestedCap = yield* numberFlagEffect(args, "--max-false-accept-upper");
  if (requestedCap !== undefined && (requestedCap <= 0 || requestedCap > config.maxFalseAcceptUpper)) {
    return yield* calibrateError(`advisory-calibration calibrate: --max-false-accept-upper may only lower the configured ${config.maxFalseAcceptUpper}`);
  }
  const maxFalseAcceptUpper = requestedCap ?? config.maxFalseAcceptUpper;

  const dataset = yield* loadDatasetEffect((yield* stringFlagEffect(args, "--dir")) ?? DEFAULT_CALIBRATION_DIR);
  if (!dataset.split) return yield* calibrateError(`advisory-calibration calibrate: ${dataset.paths.split} is missing; run split first`);
  const split = dataset.split;
  // Before anything is scored: the saved groups must still be the independent groups of these items.
  const stale = yield* fromSync(() => staleSplitReasons(dataset.items, split));
  if (stale.length > 0) {
    return yield* calibrateError(
      `advisory-calibration calibrate: split.json is stale (${stale.join("; ")}); rerun \`advisory-calibration split --dir ${dataset.paths.dir}\` before calibrating`,
    );
  }
  const excluded = emptyExcluded();
  const scorable = yield* fromSync(() => scorableItems(dataset, excluded));

  let probabilities: Map<string, ProbabilityRow>;
  let scoredRows: ProbabilityRow[] | null = null;
  if (engine === "replay") {
    probabilities = yield* readProbabilityRowsEffect(yield* replayRunPathEffect(dataset.paths.runs, model, yield* stringFlagEffect(args, "--run")));
  } else {
    const limit = yield* integerFlagEffect(args, "--limit");
    const toScore = limit === undefined ? scorable : scorable.slice(0, limit);
    const thresholds = config.thresholds[model] ?? { passAt: 0.85, failAt: 0.15 };
    const dbPath = yield* stringFlagEffect(args, "--db");
    const scored = yield* scoreWithKernel(toScore, { engine, model, thresholds, datasetDir: dataset.paths.dir, ...(dbPath !== undefined && { dbPath }), print });
    scoredRows = scored;
    probabilities = new Map(scored.map((row) => [row.id, row]));
  }

  const scores = probabilities;
  const report = yield* fromSync(() => buildCalibrationReport({ dataset, scorable, excluded, probabilities: scores, model, engine, maxFalseAcceptUpper }));
  if (dryRun) {
    yield* fromSync(() => print(JSON.stringify(report, null, 2)));
    return report;
  }

  const stamp = isoStamp();
  if (scoredRows) {
    // Filed under the model that served them: a fake run never lands among the real model's runs.
    const rows = scoredRows;
    const served = engine === "fake" ? (rows[0]?.served_model ?? "fake") : model;
    const runPath = join(dataset.paths.runs, ...served.split("/"), `${stamp}.jsonl`);
    yield* fromSync(() => writeJsonl(runPath, rows));
    yield* fromSync(() => print(`calibrate: ${rows.length} scored items → ${runPath}`));
  }
  const reportBase = join(dataset.paths.reports, stamp);
  yield* fromSync(() => {
    writeJson(`${reportBase}.json`, report);
    writeFileSync(`${reportBase}.md`, renderCalibrationReport(report, stamp));
  });
  yield* fromSync(() => print(`calibrate: ${report.qualification}${report.qualificationReasons.length ? ` (${report.qualificationReasons.join("; ")})` : ""} → ${reportBase}.md`));
  if (write) {
    const rawConfig = yield* fromSync((): unknown => JSON.parse(readFileSync(configPath, "utf8")));
    const next = yield* applyCalibrationToConfigEffect(rawConfig, report, new Date().toISOString());
    yield* fromSync(() => writeJson(configPath, next));
    yield* fromSync(() => print(`calibrate: thresholds[${model}] recorded in ${configPath}`));
  }
  return report;
});
