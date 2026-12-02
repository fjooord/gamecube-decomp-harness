import type { Database } from "bun:sqlite";
import { Data, Effect, Schema } from "effect"
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";

/** The compare-and-set would change run inputs that are immutable after activation. */
export class RunEnvelopeCasError extends Data.TaggedError("RunEnvelopeCasError")<{ readonly message: string }> {}

type RunEnvelopeValue = bigint | boolean | null | number | string | Uint8Array;

export const RunEnvelopeCasInput = Schema.Struct({
  allowInputsAfterActivation: Schema.mutableKey(Schema.optionalKey(Schema.Boolean)),
  blockersJson: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  desiredWorkers: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  eventId: Schema.mutableKey(Schema.String),
  expectedRevision: Schema.mutableKey(Schema.Number),
  headRevision: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  inputsJson: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  remoteApplicationIdsJson: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  runId: Schema.mutableKey(Schema.String),
  status: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  stopRequestJson: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  terminalReason: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String)))
})
export type RunEnvelopeCasInput = typeof RunEnvelopeCasInput.Type

function canonicalJson(value: unknown): string {
  const sort = (child: unknown): unknown => {
    if (Array.isArray(child)) return child.map(sort);
    if (!child || typeof child !== "object") return child;
    return Object.fromEntries(
      Object.entries(child as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, sort(nested)]),
    );
  };
  return JSON.stringify(sort(value));
}

function canonicalInputs(inputsJson: string | null): string {
  return canonicalJson(inputsJson === null ? null : JSON.parse(inputsJson));
}

/**
 * Applies one already-appended event to the run envelope under revision CAS.
 * Succeeds with false when the run is gone or its revision moved on.
 */
export const casRunEnvelopeEffect = (db: Database, input: RunEnvelopeCasInput): Effect.Effect<boolean, RunEnvelopeCasError | Rejected> =>
  Effect.gen(function* () {
    if (input.inputsJson !== undefined) {
      const inputsJson = input.inputsJson;
      const current = yield* fromSync(() => db.query("SELECT status, inputs_json FROM runs WHERE id = ? AND revision = ?").get(input.runId, input.expectedRevision) as
        | { status: string; inputs_json: string | null }
        | null);
      if (!current) return false;
      const activationAccepted = input.status === "active";
      const alreadyActivated = current.status !== "draft" && current.status !== "ready";
      if (
        (activationAccepted || alreadyActivated) &&
        !input.allowInputsAfterActivation &&
        (yield* fromSync(() => canonicalInputs(inputsJson) !== canonicalInputs(current.inputs_json)))
      ) {
        return yield* new RunEnvelopeCasError({ message: `Run ${input.runId} inputs are immutable after activation` });
      }
    }
    const assignments = ["revision = ?", "caused_by_event_id = ?"];
    const values: RunEnvelopeValue[] = [input.expectedRevision + 1, input.eventId];
    const add = (column: string, value: RunEnvelopeValue | undefined): void => {
      if (value === undefined) return;
      assignments.push(`${column} = ?`);
      values.push(value);
    };
    add("status", input.status);
    add("desired_workers", input.desiredWorkers);
    add("blockers_json", input.blockersJson);
    add("head_revision", input.headRevision);
    add("inputs_json", input.inputsJson);
    add("remote_application_ids_json", input.remoteApplicationIdsJson);
    add("stop_request_json", input.stopRequestJson);
    add("terminal_reason", input.terminalReason);
    const result = yield* fromSync(() => db
      .query(`UPDATE runs SET ${assignments.join(", ")} WHERE id = ? AND revision = ?`)
      .run(...values, input.runId, input.expectedRevision));
    return result.changes === 1;
  });

/** Applies one already-appended event to the run envelope under revision CAS. */
export function casRunEnvelope(db: Database, input: RunEnvelopeCasInput): boolean {
  return runSync(casRunEnvelopeEffect(db, input));
}
