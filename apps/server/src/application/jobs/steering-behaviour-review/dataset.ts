// The hunk dataset (`objectives/sms-real-codegen/data/sms-behaviour-change.jsonl`,
// built by `objectives/sms-real-codegen/validation/build_behaviour_dataset.py`):
// one JSON object per line, `{id, file, function, removed, added, label}` plus
// optional provenance and an optional `ir_gate` verdict for the same hunk.
import { readFileSync } from "node:fs";
import { fromSync, runSync } from "@server/core/shared/run";
import { Data, Effect, Option } from "effect";

export const BEHAVIOUR_LABELS = ["steering", "real"] as const;
export type BehaviourLabel = (typeof BEHAVIOUR_LABELS)[number];

// BehaviourHunk stays a TypeScript type: it uses BehaviourLabel, which stays a TypeScript type.
export interface BehaviourHunk {
  id: string;
  file: string;
  function: string;
  removed: string;
  added: string;
  label: BehaviourLabel;
  pr?: number | string;
  source?: string;
  /** The IR gate's label for this hunk, when a gate artifact covered it. */
  ir_gate?: BehaviourLabel;
}

function isLabel(value: unknown): value is BehaviourLabel {
  return typeof value === "string" && (BEHAVIOUR_LABELS as readonly string[]).includes(value);
}

/**
 * The gate label from an `ir_gate` field: a label string, or an object whose
 * `label` (or `verdict`) is one. Anything else counts as absent.
 */
function irGateLabel(raw: unknown): BehaviourLabel | undefined {
  if (isLabel(raw)) return raw;
  if (raw !== null && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    if (isLabel(record.label)) return record.label;
    if (isLabel(record.verdict)) return record.verdict;
  }
  return undefined;
}

/** A dataset line is not a valid behaviour hunk. */
export class BehaviourDatasetError extends Data.TaggedError("BehaviourDatasetError")<{ readonly message: string }> {}

const datasetError = (message: string) => new BehaviourDatasetError({ message });

export function parseBehaviourDataset(text: string, source = "dataset"): BehaviourHunk[] {
  return runSync(parseBehaviourDatasetEffect(text, source));
}

export const parseBehaviourDatasetEffect = (text: string, source = "dataset"): Effect.Effect<BehaviourHunk[], BehaviourDatasetError> => Effect.gen(function* () {
  const rows: BehaviourHunk[] = [];
  const seen = new Set<string>();
  for (const [index, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    const where = `${source}:${index + 1}`;
    const parsed = yield* Effect.option(fromSync((): unknown => JSON.parse(line)));
    if (Option.isNone(parsed)) return yield* datasetError(`steering-behaviour-review: ${where} is not JSON`);
    const raw = parsed.value;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return yield* datasetError(`steering-behaviour-review: ${where} is not an object`);
    const row = raw as Record<string, unknown>;
    for (const key of ["id", "file", "function", "removed", "added"] as const) {
      if (typeof row[key] !== "string") return yield* datasetError(`steering-behaviour-review: ${where}.${key} must be a string`);
    }
    if (!isLabel(row.label)) return yield* datasetError(`steering-behaviour-review: ${where}.label must be "steering" or "real"`);
    const id = row.id as string;
    if (seen.has(id)) return yield* datasetError(`steering-behaviour-review: ${where} repeats id ${id}`);
    seen.add(id);
    const gate = irGateLabel(row.ir_gate);
    rows.push({
      id,
      file: row.file as string,
      function: row.function as string,
      removed: row.removed as string,
      added: row.added as string,
      label: row.label,
      ...((typeof row.pr === "number" || typeof row.pr === "string") && { pr: row.pr }),
      ...(typeof row.source === "string" && { source: row.source }),
      ...(gate !== undefined && { ir_gate: gate }),
    });
  }
  return rows;
});

export function readBehaviourDataset(path: string): BehaviourHunk[] {
  return runSync(readBehaviourDatasetEffect(path));
}

export const readBehaviourDatasetEffect = (path: string) =>
  fromSync(() => readFileSync(path, "utf8")).pipe(Effect.flatMap((text) => parseBehaviourDatasetEffect(text, path)));
