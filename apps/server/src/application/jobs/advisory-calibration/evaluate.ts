// Two-stage calibration (plan §6.9), pure:
// 1. select thresholds on the `selection` split: sweep passAt 0.50–0.99 and
//    failAt 0.01–(passAt − 0.01) in 0.01 steps; require zero false accepts
//    on selection `unjustified` items; maximize true accepts, then minimize
//    abstains; remaining ties go to the higher passAt, then the lower failAt
//    (the more conservative pair);
// 2. evaluate that pair once on `heldout`, one unit per independent group:
//    a group is labelled when all its human labels agree (conflicting groups
//    are excluded and listed), and a group's outcome is accept when any item
//    is accepted, else abstain when any abstains, else reject — so a negative
//    group is one false accept if any of its items is accepted.
// Held-out units are human-labelled, non-synthetic items only; synthetic
// items count for selection and are reported separately. A group of either
// side whose real members' human labels disagree is left out whole.
import { invariant } from "@server/core/shared/invariant";
import { clopperPearsonUpper } from "./statistics.js";
import type { HumanLabel, SplitSide } from "./types.js";
import { Schema } from "effect"

export const Outcome = Schema.Literals(["accept", "abstain", "reject"])
export type Outcome = typeof Outcome.Type

export const Matrix = Schema.Struct({
  accept: Schema.mutableKey(Schema.Number),
  abstain: Schema.mutableKey(Schema.Number),
  reject: Schema.mutableKey(Schema.Number)
})
export type Matrix = typeof Matrix.Type

export const LabelledMatrix = Schema.Struct({
  justified: Schema.mutableKey(Matrix),
  unjustified: Schema.mutableKey(Matrix)
})
export type LabelledMatrix = typeof LabelledMatrix.Type

export const Thresholds = Schema.Struct({
  passAt: Schema.mutableKey(Schema.Number),
  failAt: Schema.mutableKey(Schema.Number)
})
export type Thresholds = typeof Thresholds.Type

// EvaluationItem stays a TypeScript type: it uses the imported type SplitSide.
export interface EvaluationItem {
  id: string;
  group: string;
  side: SplitSide;
  synthetic: boolean;
  label: HumanLabel;
  /** `synthetic-quality`: a synthetic item without a human label, labelled by the quality it was written for. */
  labelSource: "human" | "synthetic-quality";
  probability: number;
}

export const SelectionResult = Schema.Struct({
  items: Schema.mutableKey(Schema.Number),
  synthetic: Schema.mutableKey(Schema.Number),
  /** Selection groups whose real members' human labels disagree: excluded from the sweep. */
  conflictingGroups: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  thresholds: Schema.mutableKey(Schema.NullOr(Thresholds)),
  trueAccepts: Schema.mutableKey(Schema.Number),
  falseAccepts: Schema.mutableKey(Schema.Number),
  abstains: Schema.mutableKey(Schema.Number),
  /** Every selection item. */
  matrix: Schema.mutableKey(LabelledMatrix),
  /** The synthetic items alone, reported separately. */
  syntheticMatrix: Schema.mutableKey(LabelledMatrix)
})
export type SelectionResult = typeof SelectionResult.Type

export const HeldoutResult = Schema.Struct({
  /** Labelled, non-conflicting held-out groups. */
  groups: Schema.mutableKey(Schema.Number),
  negativeGroups: Schema.mutableKey(Schema.Number),
  positiveGroups: Schema.mutableKey(Schema.Number),
  conflictingGroups: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  groupMatrix: Schema.mutableKey(Schema.NullOr(LabelledMatrix)),
  itemMatrix: Schema.mutableKey(Schema.NullOr(LabelledMatrix)),
  falseAccepts: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  /** Accepted groups / groups. */
  acceptRate: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  /** Abstained groups / groups. */
  abstainRate: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  /** One-sided 95 % Clopper–Pearson upper bound on the false-accept rate over negative groups, rounded for display (qualify compares the exact bound). */
  upper95: Schema.mutableKey(Schema.NullOr(Schema.Number))
})
export type HeldoutResult = typeof HeldoutResult.Type

/** Reported numbers are rounded to 6 decimals so reports are byte-stable. */
export function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

const EPS = 1e-9;

/** The kernel's bool rule (plan §4.3): p ≥ passAt passes, p ≤ failAt fails, else abstain. */
export function outcomeOf(probability: number, t: Thresholds): Outcome {
  if (probability >= t.passAt - EPS) return "accept";
  if (probability <= t.failAt + EPS) return "reject";
  return "abstain";
}

function emptyMatrix(): Matrix {
  return { accept: 0, abstain: 0, reject: 0 };
}

function emptyLabelled(): LabelledMatrix {
  return { justified: emptyMatrix(), unjustified: emptyMatrix() };
}

function matrixOf(items: readonly EvaluationItem[], t: Thresholds): LabelledMatrix {
  const matrix = emptyLabelled();
  for (const item of items) matrix[item.label][outcomeOf(item.probability, t)] += 1;
  return matrix;
}

const cents = (value: number) => Number((value / 100).toFixed(2));

/** `conflictingGroups` (calibrate.ts) are listed only: the caller has already left their items out of `selection`. */
export function selectThresholds(selection: readonly EvaluationItem[], conflictingGroups: readonly string[] = []): SelectionResult {
  const syntheticItems = selection.filter((item) => item.synthetic);
  let best: { passC: number; failC: number; trueAccepts: number; abstains: number } | null = null;
  for (let passC = 50; passC <= 99; passC += 1) {
    const passAt = cents(passC);
    let falseAccepts = 0;
    let trueAccepts = 0;
    for (const item of selection) {
      if (item.probability < passAt - EPS) continue;
      if (item.label === "unjustified") falseAccepts += 1;
      else trueAccepts += 1;
    }
    if (falseAccepts > 0) continue;
    for (let failC = 1; failC <= passC - 1; failC += 1) {
      const t = { passAt, failAt: cents(failC) };
      const abstains = selection.filter((item) => outcomeOf(item.probability, t) === "abstain").length;
      const better =
        best === null ||
        trueAccepts > best.trueAccepts ||
        (trueAccepts === best.trueAccepts &&
          (abstains < best.abstains ||
            (abstains === best.abstains && (passC > best.passC || (passC === best.passC && failC < best.failC)))));
      if (better) best = { passC, failC, trueAccepts, abstains };
    }
  }
  if (selection.length === 0 || best === null) {
    return {
      items: selection.length,
      synthetic: syntheticItems.length,
      conflictingGroups: [...conflictingGroups],
      thresholds: null,
      trueAccepts: 0,
      falseAccepts: 0,
      abstains: 0,
      matrix: emptyLabelled(),
      syntheticMatrix: emptyLabelled(),
    };
  }
  const thresholds = { passAt: cents(best.passC), failAt: cents(best.failC) };
  return {
    items: selection.length,
    synthetic: syntheticItems.length,
    conflictingGroups: [...conflictingGroups],
    thresholds,
    trueAccepts: best.trueAccepts,
    falseAccepts: 0,
    abstains: best.abstains,
    matrix: matrixOf(selection, thresholds),
    syntheticMatrix: matrixOf(syntheticItems, thresholds),
  };
}

/**
 * `knownConflicts`: held-out groups whose human labels disagree across ALL
 * their real members, scored or not (calibrate.ts); they are excluded and
 * listed even when the disagreeing member was filtered out before scoring.
 */
export function evaluateHeldout(heldout: readonly EvaluationItem[], t: Thresholds | null, knownConflicts: ReadonlySet<string> = new Set()): HeldoutResult {
  const byGroup = new Map<string, EvaluationItem[]>();
  for (const item of heldout) {
    // calibrate.ts drops synthetic held-out items, and a real item's label is always human.
    invariant(!item.synthetic && item.labelSource === "human", `held-out item ${item.id} is not a human-labelled real item`);
    const members = byGroup.get(item.group);
    if (members) members.push(item);
    else byGroup.set(item.group, [item]);
  }
  const conflicts = new Set(knownConflicts);
  const units: Array<{ label: HumanLabel; items: EvaluationItem[] }> = [];
  for (const group of [...byGroup.keys()].sort()) {
    const items = byGroup.get(group)!;
    const labels = new Set(items.map((item) => item.label));
    if (labels.size > 1) conflicts.add(group);
    if (conflicts.has(group)) continue;
    units.push({ label: items[0]!.label, items });
  }
  const conflictingGroups = [...conflicts].sort();
  const negativeGroups = units.filter((unit) => unit.label === "unjustified").length;
  const positiveGroups = units.length - negativeGroups;
  if (t === null) {
    return {
      groups: units.length,
      negativeGroups,
      positiveGroups,
      conflictingGroups,
      groupMatrix: null,
      itemMatrix: null,
      falseAccepts: null,
      acceptRate: null,
      abstainRate: null,
      upper95: null,
    };
  }
  const groupMatrix = emptyLabelled();
  for (const unit of units) {
    const outcomes = new Set(unit.items.map((item) => outcomeOf(item.probability, t)));
    const outcome: Outcome = outcomes.has("accept") ? "accept" : outcomes.has("abstain") ? "abstain" : "reject";
    groupMatrix[unit.label][outcome] += 1;
  }
  const itemMatrix = matrixOf(
    units.flatMap((unit) => unit.items),
    t,
  );
  const falseAccepts = groupMatrix.unjustified.accept;
  const rate = (count: number) => (units.length === 0 ? null : round6(count / units.length));
  return {
    groups: units.length,
    negativeGroups,
    positiveGroups,
    conflictingGroups,
    groupMatrix,
    itemMatrix,
    falseAccepts,
    acceptRate: rate(groupMatrix.justified.accept + groupMatrix.unjustified.accept),
    abstainRate: rate(groupMatrix.justified.abstain + groupMatrix.unjustified.abstain),
    upper95: round6(clopperPearsonUpper(falseAccepts, negativeGroups)),
  };
}

export const QualificationBars = Schema.Struct({
  minNegativeGroups: Schema.mutableKey(Schema.Number),
  minPositiveGroups: Schema.mutableKey(Schema.Number),
  maxFalseAcceptUpper: Schema.mutableKey(Schema.Number)
})
export type QualificationBars = typeof QualificationBars.Type

export const Qualification = Schema.Struct({
  qualification: Schema.mutableKey(Schema.Literals(["exploratory", "enforcement-qualified"])),
  reasons: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))
})
export type Qualification = typeof Qualification.Type

/** `enforcement-qualified` only when every bar is met (plan §6.9); otherwise `exploratory` with every missed bar. */
export function qualify(selection: SelectionResult, heldout: HeldoutResult, bars: QualificationBars, hashes: { labelSetHash: string | null; splitHash: string | null }): Qualification {
  const reasons: string[] = [];
  if (selection.thresholds === null) {
    reasons.push(selection.items === 0 ? "no scored selection items" : "no threshold pair has zero false accepts on selection");
  }
  if (heldout.negativeGroups < bars.minNegativeGroups) {
    reasons.push(`held-out negative groups ${heldout.negativeGroups} < ${bars.minNegativeGroups}`);
  }
  if (heldout.positiveGroups < bars.minPositiveGroups) {
    reasons.push(`held-out positive groups ${heldout.positiveGroups} < ${bars.minPositiveGroups}`);
  }
  // The bar is compared at full precision; the reported upper95 is rounded for display only.
  if (heldout.falseAccepts !== null && clopperPearsonUpper(heldout.falseAccepts, heldout.negativeGroups) > bars.maxFalseAcceptUpper) {
    reasons.push(`Clopper–Pearson upper95 ${heldout.upper95} > maxFalseAcceptUpper ${bars.maxFalseAcceptUpper}`);
  }
  if (!hashes.labelSetHash || !hashes.splitHash) reasons.push("labelSetHash or splitHash missing");
  return { qualification: reasons.length === 0 ? "enforcement-qualified" : "exploratory", reasons };
}
