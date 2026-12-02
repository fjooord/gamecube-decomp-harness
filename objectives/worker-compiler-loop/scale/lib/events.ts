import { appendFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { Effect, Schema } from "effect"
import { runSync } from "@server/core/shared/run.js";
import { optionalEnv } from "./effect-steps.js";

/**
 * One JSON line per measured event. Every process of a run (orchestrator,
 * worker children, fake Daytona) appends to its own file under
 * `<out>/events/`, so no process ever shares a file handle; `report.ts`
 * merges them.
 */
export const ScaleEvent = Schema.Union([Schema.Struct({ kind: Schema.mutableKey(Schema.Literal("api")), op: Schema.mutableKey(Schema.String), ms: Schema.mutableKey(Schema.Number), ok: Schema.mutableKey(Schema.Boolean), status: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))), error: Schema.mutableKey(Schema.optionalKey(Schema.String)), sandboxId: Schema.mutableKey(Schema.optionalKey(Schema.String)) }), Schema.Struct({ kind: Schema.mutableKey(Schema.Literal("exec")), step: Schema.mutableKey(Schema.String), ms: Schema.mutableKey(Schema.Number), exitCode: Schema.mutableKey(Schema.NullOr(Schema.Number)), sandboxId: Schema.mutableKey(Schema.String), argv0: Schema.mutableKey(Schema.String) }), Schema.Struct({ kind: Schema.mutableKey(Schema.Literal("host_spawn")), step: Schema.mutableKey(Schema.String), ms: Schema.mutableKey(Schema.Number), exitCode: Schema.mutableKey(Schema.NullOr(Schema.Number)), argv: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))), cpuMs: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))) }), Schema.Struct({ kind: Schema.mutableKey(Schema.Literal("sandbox")), action: Schema.mutableKey(Schema.Literals(["create", "delete"])), sandboxId: Schema.mutableKey(Schema.String), ms: Schema.mutableKey(Schema.Number), ok: Schema.mutableKey(Schema.Boolean), purpose: Schema.mutableKey(Schema.String), error: Schema.mutableKey(Schema.optionalKey(Schema.String)) }), Schema.Struct({ kind: Schema.mutableKey(Schema.Literal("sqlite_lock")), ms: Schema.mutableKey(Schema.Number), busyError: Schema.mutableKey(Schema.Boolean) }), Schema.Struct({ kind: Schema.mutableKey(Schema.Literal("phase")), phase: Schema.mutableKey(Schema.String), ms: Schema.mutableKey(Schema.Number), ok: Schema.mutableKey(Schema.Boolean), workerId: Schema.mutableKey(Schema.optionalKey(Schema.String)), error: Schema.mutableKey(Schema.optionalKey(Schema.String)) }), Schema.Struct({ kind: Schema.mutableKey(Schema.Literal("attempt")), workerId: Schema.mutableKey(Schema.String), targetKind: Schema.mutableKey(Schema.String), unit: Schema.mutableKey(Schema.String), symbol: Schema.mutableKey(Schema.String), ok: Schema.mutableKey(Schema.Boolean), ms: Schema.mutableKey(Schema.Number), status: Schema.mutableKey(Schema.optionalKey(Schema.String)), failure: Schema.mutableKey(Schema.optionalKey(Schema.String)), verdict: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))) }), Schema.Struct({ kind: Schema.mutableKey(Schema.Literal("proc_sample")), pid: Schema.mutableKey(Schema.Number), role: Schema.mutableKey(Schema.String), rssKb: Schema.mutableKey(Schema.Number), cpuSeconds: Schema.mutableKey(Schema.Number) }), Schema.Struct({ kind: Schema.mutableKey(Schema.Literal("integration")), ms: Schema.mutableKey(Schema.Number), processed: Schema.mutableKey(Schema.Number), applied: Schema.mutableKey(Schema.Number), failed: Schema.mutableKey(Schema.Number) }), Schema.Struct({ kind: Schema.mutableKey(Schema.Literal("control")), action: Schema.mutableKey(Schema.String), detail: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))) }), Schema.Struct({ kind: Schema.mutableKey(Schema.Literal("failure")), failureKind: Schema.mutableKey(Schema.String), detail: Schema.mutableKey(Schema.String), workerId: Schema.mutableKey(Schema.optionalKey(Schema.String)), step: Schema.mutableKey(Schema.optionalKey(Schema.String)) })])
export type ScaleEvent = typeof ScaleEvent.Type

export interface EventSink {
  emit(event: ScaleEvent): void;
  readonly path: string | null;
}

const noop: EventSink = { emit() {}, path: null };

export function fileEventSink(outDir: string, role: string, context: Record<string, unknown> = {}): EventSink {
  const dir = resolve(outDir, "events");
  mkdirSync(dir, { recursive: true });
  const path = resolve(dir, `${role}-${process.pid}.jsonl`);
  return {
    path,
    emit(event) {
      appendFileSync(path, `${JSON.stringify({ t: Date.now(), role, pid: process.pid, ...context, ...event })}\n`);
    },
  };
}

/** The sink named by `SCALE_EVENTS_DIR` (worker children and the fake server inherit it), else a no-op. */
export const envEventSinkEffect = (role: string, context: Record<string, unknown> = {}): Effect.Effect<EventSink> =>
  Effect.gen(function* () {
    const dir = yield* optionalEnv("SCALE_EVENTS_DIR");
    return dir ? fileEventSink(dir, role, context) : noop;
  });

export function envEventSink(role: string, context: Record<string, unknown> = {}): EventSink {
  return runSync(envEventSinkEffect(role, context));
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** HTTP-ish status of a thrown SDK/fake error (429 detection), when it carries one. */
export function errorStatus(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const value = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  for (const candidate of [value.status, value.statusCode, value.response?.status]) {
    if (typeof candidate === "number") return candidate;
  }
  const match = /status code (\d{3})/.exec(errorText(error));
  return match ? Number(match[1]) : null;
}
