import { Effect, Result, Schema } from "effect"
import { fromPromise, fromSync, runPromise } from "@server/core/shared/run.js";

/**
 * Whether a native-capture tool call measured anything (readiness item 6).
 *
 * The worker tools return an envelope (`commandToolPayload`: `exit_code`,
 * `tool_error`, `parsed`) around the script's own JSON. A clean envelope says
 * only that the script ran: `snapshot.py --capture decisions` and
 * `compare_sources.py` report `status: "unavailable"` (or
 * `unit_build_failed`, `trace_invalid`, ...) with exit code 0.
 *
 * What a successful run prints differs per operation (mwcc_alloc/api):
 * - `snapshot.py --capture decisions` prints a capture envelope
 *   (`format: "mwcc-alloc-native-capture-v1"`) whose `files` name the
 *   artifacts it wrote; the decisions document itself is the `kind:
 *   "decisions"` file (`decisions.json`, schema `mwcc-decisions-v1`). It is
 *   loaded and validated: a measurement counts only when it exists, parses and
 *   is the decisions document of the captured function.
 * - `compare_sources.py` prints the diff itself (schema
 *   `mwcc-decision-diff-v1`, `changes`, possibly truncated) and saves the
 *   whole diff at `full_report`, which is loaded and validated too.
 */

export const NativeOperation = Schema.Literals(["native_decisions", "compare_sources"])
export type NativeOperation = typeof NativeOperation.Type

/** The schema each operation's measured document must carry (mwcc_alloc/api/decisions.py). */
export const NATIVE_SCHEMAS: Record<NativeOperation, string> = {
  native_decisions: "mwcc-decisions-v1",
  compare_sources: "mwcc-decision-diff-v1",
};

/** snapshot.py's capture envelope format. */
export const NATIVE_CAPTURE_FORMAT = "mwcc-alloc-native-capture-v1";

/** Reads a checkout-relative artifact the tool wrote in the sandbox. */
export type NativeArtifactReader = (repoRelativePath: string) => Promise<string>;

export const NativeMeasurement = Schema.Union([Schema.Struct({ ok: Schema.mutableKey(Schema.Literal(true)), schema: Schema.mutableKey(Schema.String) }), Schema.Struct({ ok: Schema.mutableKey(Schema.Literal(false)), reason: Schema.mutableKey(Schema.Literals(["tool_failed", "unavailable", "not_ok", "malformed"])), detail: Schema.mutableKey(Schema.String) })])
export type NativeMeasurement = typeof NativeMeasurement.Type

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

const malformed = (detail: string): NativeMeasurement => ({ ok: false, reason: "malformed", detail });

const loadArtifact = (readArtifact: NativeArtifactReader | undefined, path: string, what: string): Effect.Effect<Record<string, unknown> | string> =>
  Effect.gen(function* () {
    if (!readArtifact) return `${what} ${path} cannot be read here`;
    const read = yield* Effect.result(fromPromise(() => readArtifact(path)));
    if (Result.isFailure(read)) {
      const error = read.failure.cause;
      return `${what} ${path} is unreadable: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200);
    }
    const parsed = yield* Effect.result(fromSync((): unknown => JSON.parse(read.success)));
    if (Result.isFailure(parsed)) return `${what} ${path} is not JSON`;
    return record(parsed.success) ?? `${what} ${path} is not a JSON object`;
  });

const classifyDecisions = (inner: Record<string, unknown>, readArtifact?: NativeArtifactReader): Effect.Effect<NativeMeasurement> =>
  Effect.gen(function* () {
    const schema = NATIVE_SCHEMAS.native_decisions;
    if (inner.format !== NATIVE_CAPTURE_FORMAT) return malformed(`format ${JSON.stringify(inner.format)}, expected ${NATIVE_CAPTURE_FORMAT}`);
    if (typeof inner.function !== "string" || !inner.function) return malformed("capture without its function");
    const files = Array.isArray(inner.files) ? inner.files.map(record) : [];
    const decisionsPath = files.find((file) => file?.kind === "decisions")?.path;
    if (typeof decisionsPath !== "string" || !decisionsPath) return malformed("capture without a decisions artifact");
    const doc = yield* loadArtifact(readArtifact, decisionsPath, "decisions artifact");
    if (typeof doc === "string") return malformed(doc);
    if (doc.schema !== schema) return malformed(`decisions artifact schema ${JSON.stringify(doc.schema)}, expected ${schema}`);
    if (doc.function !== inner.function) return malformed(`decisions artifact is for ${JSON.stringify(doc.function)}, not ${inner.function}`);
    if (!Array.isArray(doc.vregs) || !record(doc.coloring)) return malformed("decisions artifact without its vregs/coloring");
    const measured: NativeMeasurement = { ok: true, schema };
    return measured;
  });

const classifyCompare = (inner: Record<string, unknown>, readArtifact?: NativeArtifactReader): Effect.Effect<NativeMeasurement> =>
  Effect.gen(function* () {
    const schema = NATIVE_SCHEMAS.compare_sources;
    if (inner.schema !== schema) return malformed(`schema ${JSON.stringify(inner.schema)}, expected ${schema}`);
    if (!Array.isArray(inner.changes)) return malformed(`${schema} without its changes`);
    if (inner.full_report !== undefined) {
      if (typeof inner.full_report !== "string" || !inner.full_report) return malformed("full_report is not a path");
      const full = yield* loadArtifact(readArtifact, inner.full_report, "full report");
      if (typeof full === "string") return malformed(full);
      if (full.schema !== schema || full.status !== "ok" || !Array.isArray(full.changes)) return malformed(`full report ${inner.full_report} is not an ok ${schema}`);
      if (full.function !== inner.function) return malformed(`full report is for ${JSON.stringify(full.function)}, not ${JSON.stringify(inner.function)}`);
    }
    const measured: NativeMeasurement = { ok: true, schema };
    return measured;
  });

export const classifyNativeResultEffect = (operation: NativeOperation, envelope: unknown, readArtifact?: NativeArtifactReader): Effect.Effect<NativeMeasurement> =>
  Effect.suspend(() => {
    const outer = record(envelope);
    if (!outer) return Effect.succeed(malformed("no JSON tool result"));
    if (outer.tool_error || outer.status === "sandbox_required" || (outer.exit_code !== undefined && outer.exit_code !== 0)) {
      return Effect.succeed<NativeMeasurement>({ ok: false, reason: "tool_failed", detail: String(outer.error_summary ?? outer.status ?? `exit ${String(outer.exit_code)}`).slice(0, 200) });
    }
    const inner = record(outer.parsed);
    if (!inner) return Effect.succeed(malformed("no parsed result"));
    if (inner.status === "unavailable") return Effect.succeed<NativeMeasurement>({ ok: false, reason: "unavailable", detail: String(inner.unavailable ?? "unavailable").slice(0, 200) });
    if (inner.status !== "ok") return Effect.succeed<NativeMeasurement>({ ok: false, reason: "not_ok", detail: `status ${JSON.stringify(inner.status)}` });
    return operation === "native_decisions" ? classifyDecisions(inner, readArtifact) : classifyCompare(inner, readArtifact);
  });

export function classifyNativeResult(operation: NativeOperation, envelope: unknown, readArtifact?: NativeArtifactReader): Promise<NativeMeasurement> {
  return runPromise(classifyNativeResultEffect(operation, envelope, readArtifact));
}
