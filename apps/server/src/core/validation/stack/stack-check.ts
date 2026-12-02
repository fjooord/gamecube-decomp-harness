import type { StackFramePolicy } from "@server/core/game-registry/resolver.js";
import { gameBuildLayout, type GameBuildValidation } from "@server/core/game-registry/build-layout.js";
import { SANDBOX_TOOLPACK_ROOT } from "@server/core/tools/wrappers/workspace-tool-exec.js";
import { type CommandResult, type WorkspaceExec } from "@server/infrastructure/shell";
import { type RunCommandFailure, runCommandEffect } from "@server/infrastructure/shell/run-command.js";
import { Effect, Exit, Schema } from "effect"
import { fromPromise, reason, type Rejected, runPromise } from "@server/core/shared/run";

/**
 * Runner side of the SMS stack-frame policy. The shared checker
 * `toolpacks/gamecube-decomp/_impl/gamecube/tools/stack_check.py` compares
 * two objects function by function and says whether they differ only in the
 * stack frame (`stwu r1`/`addi r1,r1` immediates and `N(r1)` offsets).
 * Every call fails open: a missing or broken checker leaves the attempt to
 * the normal score rules and only records a warning.
 */
export const STACK_CHECK_TOOLPACK_PATH = "_impl/gamecube/tools/stack_check.py";
export const SANDBOX_STACK_CHECK_SCRIPT = `${SANDBOX_TOOLPACK_ROOT}/gamecube-decomp/${STACK_CHECK_TOOLPACK_PATH}`;
export const STACK_CHECK_TIMEOUT_MS = 120_000;
/** Leave-one-out costs one TU compile per hunk; above this the per-hunk check is skipped. */
export const STACK_HUNK_CHECK_MAX_HUNKS = 8;

export const StackFunctionClass = Schema.Literals(["identical", "stack_only", "code", "only_a", "only_b"])
export type StackFunctionClass = typeof StackFunctionClass.Type

export const StackObjectsFunction = Schema.Struct({
  name: Schema.mutableKey(Schema.String),
  class: Schema.mutableKey(StackFunctionClass),
  frame_a: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  frame_b: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  first_diff: Schema.mutableKey(Schema.optional(Schema.NullOr(Schema.Struct({ a: Schema.mutableKey(Schema.optionalKey(Schema.String)), b: Schema.mutableKey(Schema.optionalKey(Schema.String)) }))))
})
export type StackObjectsFunction = typeof StackObjectsFunction.Type

export const StackObjectsReport = Schema.Struct({
  functions: Schema.mutableKey(Schema.mutable(Schema.Array(StackObjectsFunction))),
  data: Schema.mutableKey(Schema.Literals(["identical", "differs"]))
})
export type StackObjectsReport = typeof StackObjectsReport.Type

export type StackCheckRunner = (args: string[]) => Promise<CommandResult>;

export type StackCheckOutcome<T> = { ok: true; value: T } | { ok: false; error: string };

export function stopsAtFrame(policy: StackFramePolicy | string | null | undefined): boolean {
  return policy === "stop_at_frame";
}

/** A checker run that could not start comes back as exit 127 with the reason as stderr: every call fails open. */
const exitOr127 = (run: Effect.Effect<CommandResult, RunCommandFailure>): Effect.Effect<CommandResult> =>
  Effect.exit(run).pipe(
    Effect.map((exit): CommandResult => {
      if (Exit.isSuccess(exit)) return exit.value;
      const error = reason(exit.cause);
      return { exitCode: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
    }),
  );

/** Runs the toolpack copy synced into the worker sandbox, from the workspace root. */
export function workspaceStackCheckRunner(exec: WorkspaceExec, options: { timeoutMs?: number } = {}): StackCheckRunner {
  return (args) => runPromise(exitOr127(fromPromise(() => exec.exec(["python3", SANDBOX_STACK_CHECK_SCRIPT, ...args], {
    timeoutMs: options.timeoutMs ?? STACK_CHECK_TIMEOUT_MS,
    env: { ORCH_STACK_FRAME_POLICY: "stop_at_frame" },
  }))));
}

/** Runs the host toolpack copy against a local checkout (backfill). */
export function hostStackCheckRunner(scriptPath: string, cwd: string, options: { timeoutMs?: number } = {}): StackCheckRunner {
  return (args) => runPromise(exitOr127(runCommandEffect(cwd, ["python3", scriptPath, ...args], {
    timeoutMs: options.timeoutMs ?? STACK_CHECK_TIMEOUT_MS,
    env: { ORCH_STACK_FRAME_POLICY: "stop_at_frame" },
  })));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finiteOrNull(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizedClass(value: unknown): StackFunctionClass | null {
  const text = typeof value === "string" ? value.trim().toLowerCase().replaceAll("-", "_") : "";
  return text === "identical" || text === "stack_only" || text === "code" || text === "only_a" || text === "only_b" ? text : null;
}

function invocationError(result: CommandResult, label: string): string {
  const stderr = result.stderr.trim();
  return `stack_check.py ${label} exited ${result.exitCode}${stderr ? `: ${stderr.slice(-400)}` : ""}`;
}

export function parseStackObjectsReport(stdout: string): StackObjectsReport | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.functions)) return null;
  const functions: StackObjectsFunction[] = [];
  for (const row of parsed.functions) {
    if (!isRecord(row) || typeof row.name !== "string") return null;
    const cls = normalizedClass(row.class);
    if (!cls) return null;
    functions.push({
      name: row.name,
      class: cls,
      frame_a: finiteOrNull(row.frame_a),
      frame_b: finiteOrNull(row.frame_b),
      first_diff: isRecord(row.first_diff) ? (row.first_diff as StackObjectsFunction["first_diff"]) : null,
    });
  }
  return { functions, data: parsed.data === "differs" ? "differs" : "identical" };
}

/** `stack_check.py objects A.o B.o --json`. A runner that rejects fails with Rejected. */
export const compareStackObjectsEffect = (
  runner: StackCheckRunner,
  objectA: string,
  objectB: string,
): Effect.Effect<StackCheckOutcome<StackObjectsReport>, Rejected> =>
  fromPromise(() => runner(["objects", objectA, objectB, "--json"])).pipe(
    Effect.map((result): StackCheckOutcome<StackObjectsReport> => {
      if (result.exitCode !== 0) return { ok: false, error: invocationError(result, "objects") };
      const report = parseStackObjectsReport(result.stdout);
      return report ? { ok: true, value: report } : { ok: false, error: "stack_check.py objects did not return the expected JSON" };
    }),
  );

/** `stack_check.py objects A.o B.o --json`. */
export function compareStackObjects(
  runner: StackCheckRunner,
  objectA: string,
  objectB: string,
): Promise<StackCheckOutcome<StackObjectsReport>> {
  return runPromise(compareStackObjectsEffect(runner, objectA, objectB));
}

/** The target object (`build/<ver>/obj/<object>.o`) dtk-template pairs with a report unit. */
export function targetObjectPathForUnit(unit: string, validation?: GameBuildValidation | null): string | null {
  const objectName = unit.replaceAll("\\", "/").replace(/^\.\//, "").split("/").slice(1).join("/");
  if (!objectName || /\.[^/.]+$/.test(objectName)) return null;
  return `${gameBuildLayout(validation).objRoot}/${objectName}.o`;
}

export const StackPerturbation = Schema.Struct({
  /** Functions whose code or frame differs between the two objects. */
  changedFunctions: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  stackOnlyFunctions: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  codeFunctions: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  dataChanged: Schema.mutableKey(Schema.Boolean),
  /** Something changed and every change is a stack-frame change. */
  stackOnly: Schema.mutableKey(Schema.Boolean)
})
export type StackPerturbation = typeof StackPerturbation.Type

/** Reads `objects <before> <after>`: was the edit only a stack-frame move? */
export function stackPerturbation(report: StackObjectsReport): StackPerturbation {
  const changed = report.functions.filter((fn) => fn.class !== "identical");
  const stackOnlyFunctions = changed.filter((fn) => fn.class === "stack_only").map((fn) => fn.name);
  const codeFunctions = changed.filter((fn) => fn.class !== "stack_only").map((fn) => fn.name);
  const dataChanged = report.data === "differs";
  return {
    changedFunctions: changed.map((fn) => fn.name),
    stackOnlyFunctions,
    codeFunctions,
    dataChanged,
    stackOnly: changed.length > 0 && codeFunctions.length === 0 && !dataChanged,
  };
}

export const StackRemaining = Schema.Struct({
  class: Schema.mutableKey(Schema.Union([StackFunctionClass, Schema.Literal("missing")])),
  frameCompiled: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  frameTarget: Schema.mutableKey(Schema.NullOr(Schema.Number))
})
export type StackRemaining = typeof StackRemaining.Type

/** Reads `objects <compiled> <target>` for one function: what is left to match? */
export function stackRemainingForSymbol(report: StackObjectsReport, symbol: string): StackRemaining {
  const row = report.functions.find((fn) => fn.name === symbol);
  return row
    ? { class: row.class, frameCompiled: row.frame_a, frameTarget: row.frame_b }
    : { class: "missing", frameCompiled: null, frameTarget: null };
}

export function countDiffHunks(diffText: string): number {
  return diffText.split(/\r?\n/).filter((line) => line.startsWith("@@ ")).length;
}

export const StackHunkVerdict = Schema.Struct({
  file: Schema.mutableKey(Schema.String),
  index: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  header: Schema.mutableKey(Schema.NullOr(Schema.String)),
  /** The hunk's `effect`: none, stack_only, code, build_break or unaudited. */
  class: Schema.mutableKey(Schema.String)
})
export type StackHunkVerdict = typeof StackHunkVerdict.Type

/**
 * `stack_check.py hunks --repo . --base <rev> --files <paths> --json`:
 * leave-one-out over the worktree's diff against the claim base. Each hunk
 * record carries `effect` (`none|stack_only|code|build_break|unaudited`).
 */
export function stackHunksArgs(params: { baseRevision: string; paths: string[] }): string[] {
  // `changed` keeps header hunks to the TUs the attempt touched, inside the
  // validation timeout; the worker's own unit is covered by the objects check.
  return [
    "hunks", "--repo", ".", "--base", params.baseRevision, "--header-scope", "changed", "--json",
    ...(params.paths.length > 0 ? ["--files", ...params.paths] : []),
  ];
}

function hunkHeader(row: Record<string, unknown>): string | null {
  const base = isRecord(row.base) ? row.base : null;
  const head = isRecord(row.head) ? row.head : null;
  if (!base || !head) return null;
  return `@@ -${base.start},${base.count} +${head.start},${head.count} @@`;
}

export function parseStackHunks(stdout: string): StackHunkVerdict[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const rows = isRecord(parsed) && Array.isArray(parsed.hunks) ? parsed.hunks : null;
  if (!rows) return null;
  const verdicts: StackHunkVerdict[] = [];
  for (const row of rows) {
    if (!isRecord(row)) return null;
    if (typeof row.effect !== "string") return null;
    verdicts.push({
      file: typeof row.file === "string" ? row.file : "",
      index: finiteOrNull(row.index),
      header: hunkHeader(row),
      class: row.effect,
    });
  }
  return verdicts;
}

/** `stack_check.py hunks`. A runner that rejects fails with Rejected. */
export const checkStackHunksEffect = (
  runner: StackCheckRunner,
  params: { baseRevision: string; paths: string[] },
): Effect.Effect<StackCheckOutcome<StackHunkVerdict[]>, Rejected> =>
  fromPromise(() => runner(stackHunksArgs(params))).pipe(
    Effect.map((result): StackCheckOutcome<StackHunkVerdict[]> => {
      if (result.exitCode !== 0) return { ok: false, error: invocationError(result, "hunks") };
      const verdicts = parseStackHunks(result.stdout);
      return verdicts ? { ok: true, value: verdicts } : { ok: false, error: "stack_check.py hunks did not return the expected JSON" };
    }),
  );

export function checkStackHunks(
  runner: StackCheckRunner,
  params: { baseRevision: string; paths: string[] },
): Promise<StackCheckOutcome<StackHunkVerdict[]>> {
  return runPromise(checkStackHunksEffect(runner, params));
}

export function describeHunk(hunk: StackHunkVerdict): string {
  return [hunk.file || "<unknown file>", hunk.header ?? (hunk.index != null ? `hunk ${hunk.index}` : null)].filter(Boolean).join(" ");
}

export const STACK_ONLY_PERTURBATION_INSTRUCTION =
  "SMS bans edits whose only effect is the stack frame (padding or unused locals, operand swaps like `0 <= x`, alignment tricks, inlines chosen for frame size). Revert this edit. Then fix non-stack mismatches (instructions, registers, branches, relocations, data), or stop: when only the stack frame differs from the target, stop and report frame-only; it is never an exact claim.";

export function stackOnlyPerturbationReason(params: { functions?: string[]; hunks?: StackHunkVerdict[] }): string {
  const what = params.hunks && params.hunks.length > 0
    ? `hunk ${params.hunks.map(describeHunk).join("; ")} only moved the stack frame`
    : `the edit only moved the stack frame of ${(params.functions ?? []).join(", ") || "the changed functions"}`;
  return `stack_only_perturbation: ${what} (frame size or r1 stack offsets; no instruction, register, branch, relocation or data change). ${STACK_ONLY_PERTURBATION_INSTRUCTION}`;
}

/** What the runner learned about one attempt under `stop_at_frame`; recorded on the runner validation. */
export const WorkerStackPolicyResult = Schema.Struct({
  policy: Schema.mutableKey(Schema.Literal("stop_at_frame")),
  /** evaluated: the checker ran; unavailable: it could not run, so the attempt keeps today's rules (fail open). */
  status: Schema.mutableKey(Schema.Literals(["evaluated", "unavailable"])),
  warnings: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  /** The target function against the target object after the attempt. */
  remaining: Schema.mutableKey(Schema.NullOr(StackRemaining)),
  /** True when the target's only remaining difference is the stack frame: the function is done. */
  targetStackOnly: Schema.mutableKey(Schema.Boolean),
  /** Reference object (last accepted, else pre-worker) against the attempt object. */
  perturbation: Schema.mutableKey(Schema.NullOr(StackPerturbation)),
  hunks: Schema.mutableKey(Schema.NullOr(Schema.Struct({ status: Schema.mutableKey(Schema.Literals(["evaluated", "skipped", "unavailable"])), count: Schema.mutableKey(Schema.Number), reason: Schema.mutableKey(Schema.optionalKey(Schema.String)), stackOnly: Schema.mutableKey(Schema.mutable(Schema.Array(StackHunkVerdict))) }))),
  rejected: Schema.mutableKey(Schema.Boolean),
  reason: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type WorkerStackPolicyResult = typeof WorkerStackPolicyResult.Type
