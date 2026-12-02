import { randomUUID } from "node:crypto";
import { type Config, Data, Effect } from "effect";
import { fromPromise, fromSync, runPromise, runSync, type Rejected } from "@server/core/shared/run";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { packageRoot } from "@server/core/knowledge";
import type { WorkerCycleResult } from "@server/core/harness-runtime/phases/running/workers/worker-cycle.js";
import type { AdvisoryAdjudicationMode, GlobalArgs, WriteSetIntegrationFlags } from "@server/core/game-registry/runtime-options.js";
import { baseConfigureCommand, configureCommandWithWrapper } from "@server/core/game-registry/configure-command.js";
import {
  isHostToolPlatform,
  requiredStateToolArtifactError,
  resolveStateToolArtifact,
  resolveToolPlatformEffect,
  type ToolPlatform,
  type ToolPlatformError,
} from "@server/core/tools/platform.js";
import type { TaskHandle, TaskOutcome, TaskSpec, TaskStatus, WorkerExecutor } from "./types.js";

/** A state tool artifact (wibo) the platform needs is missing. The message is the tools module's own. */
export class ToolArtifactMissingError extends Data.TaggedError("ToolArtifactMissingError")<{ readonly message: string; readonly cause: Error }> {}
/** A worker command was asked for without a dispatch lease id. */
export class WorkerCommandError extends Data.TaggedError("WorkerCommandError")<{ readonly message: string }> {}
/** The worker child process timed out, failed or printed something other than JSON. */
export class WorkerProcessError extends Data.TaggedError("WorkerProcessError")<{ readonly message: string; readonly cause?: unknown }> {}
/** A task handle names another executor, or a local process this executor no longer tracks. */
export class UnknownTaskHandleError extends Data.TaggedError("UnknownTaskHandleError")<{ readonly message: string }> {}
/** `kill(pid, 0)` failed with an error other than ESRCH or EPERM. */
export class ProcessProbeError extends Data.TaggedError("ProcessProbeError")<{ readonly message: string; readonly cause: unknown }> {}

const missingWibo = (stateDir: string, platform: ToolPlatform): ToolArtifactMissingError => {
  const cause = requiredStateToolArtifactError({ stateDir, name: "wibo", platform });
  return new ToolArtifactMissingError({ message: cause.message, cause });
};

function orchestratorRoot(): string {
  return packageRoot();
}

const defaultConfigureCommandEffect = (
  globals: Pick<GlobalArgs, "repoRoot" | "stateDir" | "game">,
): Effect.Effect<string, ToolArtifactMissingError | ToolPlatformError | Config.ConfigError> => Effect.gen(function* () {
  const toolPlatform = yield* resolveToolPlatformEffect();
  const base = baseConfigureCommand(globals.game);
  const localWibo = resolve(globals.repoRoot, "build", "tools", "wibo");
  if (isHostToolPlatform(toolPlatform) && existsSync(localWibo)) {
    return `${base} --wrapper build/tools/wibo`;
  }
  const wibo = resolveStateToolArtifact({ stateDir: globals.stateDir, name: "wibo", platform: toolPlatform });
  if (wibo) {
    return configureCommandWithWrapper(base, wibo);
  }
  if (!isHostToolPlatform(toolPlatform)) {
    return yield* missingWibo(globals.stateDir, toolPlatform);
  }
  return base;
});

export function defaultConfigureCommand(globals: Pick<GlobalArgs, "repoRoot" | "stateDir" | "game">): string {
  return runSync(defaultConfigureCommandEffect(globals));
}

const workerProcessEnvEffect = (
  globals: Pick<GlobalArgs, "stateDir">,
): Effect.Effect<Record<string, string | undefined>, ToolArtifactMissingError | ToolPlatformError | Config.ConfigError> => Effect.gen(function* () {
  // The child gets the whole parent environment: Config reads single keys and cannot list them.
  const env: Record<string, string | undefined> = { ...Bun.env };
  const toolPlatform = yield* resolveToolPlatformEffect();
  const wibo = resolveStateToolArtifact({ stateDir: globals.stateDir, name: "wibo", platform: toolPlatform });
  if (wibo) {
    env.MWCC_WIBO = wibo;
  } else if (!isHostToolPlatform(toolPlatform)) {
    return yield* missingWibo(globals.stateDir, toolPlatform);
  }
  return env;
});

export function workerProcessEnv(globals: Pick<GlobalArgs, "stateDir">): Record<string, string | undefined> {
  return runSync(workerProcessEnvEffect(globals));
}

interface WorkerCommandParams {
  runId: string;
  workerId: string;
  baseRev: string;
  ttlSeconds: number;
  thinkingLevel: string;
  postReturnCheckCommand: string;
  workerConfigureCommand: string;
  graphDbPath: string;
  leaseId: string;
  writeSetFlags: WriteSetIntegrationFlags;
  advisoryAdjudication: AdvisoryAdjudicationMode;
}

const workerCommandEffect = (globals: GlobalArgs, params: WorkerCommandParams): Effect.Effect<string[], WorkerCommandError> => {
  if (!params.leaseId.trim()) return Effect.fail(new WorkerCommandError({ message: "workerCommand requires a dispatch lease id" }));
  const bin = resolve(orchestratorRoot(), "apps/server/src/job-runner.ts");
  const command = [
    "bun", bin, "--repo-root", globals.repoRoot, "--state-dir", globals.stateDir,
    "--provider", globals.provider, "--model", globals.model, "--thinking-level", params.thinkingLevel,
  ];
  if (globals.gameId) command.splice(2, 0, "--game", globals.gameId);
  if (globals.dryRunAgents) command.push("--dry-run-agents");
  if (globals.agentTimeoutSeconds != null) command.push("--agent-timeout-seconds", String(globals.agentTimeoutSeconds));
  if (globals.sandboxProfile) command.push("--sandbox-profile", globals.sandboxProfile);
  command.push("worker", "--run-id", params.runId, "--worker-id", params.workerId, "--base-rev", params.baseRev);
  if (params.postReturnCheckCommand) command.push("--post-return-check-command", params.postReturnCheckCommand);
  if (params.workerConfigureCommand) command.push("--worker-configure-command", params.workerConfigureCommand);
  command.push("--lease-id", params.leaseId);
  command.push("--graph-db", params.graphDbPath);
  command.push("--write-set-widening", params.writeSetFlags.writeSetWidening);
  command.push("--advisory-adjudication", params.advisoryAdjudication);
  return Effect.succeed(command);
};

export function workerCommand(globals: GlobalArgs, params: WorkerCommandParams): string[] {
  return runSync(workerCommandEffect(globals, params));
}

const runWorkerProcessEffect = Effect.fn("runWorkerProcess")(function* (
  globals: GlobalArgs,
  params: WorkerCommandParams,
  procRegistry?: Set<{ kill: (signal?: number) => void; exited: Promise<number> }>,
) {
  const command = yield* workerCommandEffect(globals, params);
  const env = yield* workerProcessEnvEffect(globals);
  let timedOut = false;
  const proc = yield* fromSync(() => Bun.spawn(command, { cwd: orchestratorRoot(), env, stdout: "pipe", stderr: "pipe" }));
  procRegistry?.add(proc);
  void proc.exited.finally(() => procRegistry?.delete(proc));
  const timeoutMs = Math.max(60_000, Math.floor(params.ttlSeconds * 1000));
  const timeout = setTimeout(() => { timedOut = true; proc.kill(9); }, timeoutMs);
  const [stdout, stderr, exitCode] = yield* fromPromise(() =>
    Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
  ).pipe(Effect.ensuring(Effect.sync(() => clearTimeout(timeout))));
  if (timedOut) {
    return yield* new WorkerProcessError({ message: `Worker process timed out after ${Math.round(timeoutMs / 1000)}s: ${command.join(" ")}\n${stderr || stdout}` });
  }
  if (exitCode !== 0) {
    return yield* new WorkerProcessError({ message: `Worker process failed (${exitCode}): ${command.join(" ")}\n${stderr || stdout}` });
  }
  return yield* Effect.try({
    // The child is this harness's own job runner; its stdout is a WorkerCycleResult.
    try: () => JSON.parse(stdout) as WorkerCycleResult,
    catch: (error) => new WorkerProcessError({
      message: `Worker process returned non-JSON output: ${error instanceof Error ? error.message : String(error)}\n${stdout}\n${stderr}`,
      cause: error,
    }),
  });
});

export function runWorkerProcess(
  globals: GlobalArgs,
  params: WorkerCommandParams,
  procRegistry?: Set<{ kill: (signal?: number) => void; exited: Promise<number> }>,
): Promise<WorkerCycleResult> {
  return runPromise(runWorkerProcessEffect(globals, params, procRegistry));
}

interface LocalEntry {
  proc: ReturnType<typeof Bun.spawn>;
  stdout: Promise<string>;
  stderr: Promise<string>;
  startedAt: string;
  timedOut: boolean;
  cancelled: boolean;
  deadPid: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

interface LocalProcessExecutorOptions {
  isPidAlive?: (pid: number) => boolean;
  deadProcessCollectDeadlineMs?: number;
}

const probePid = (pid: number): Effect.Effect<boolean, ProcessProbeError> =>
  Effect.try({
    try: () => { process.kill(pid, 0); return true; },
    catch: (error) => new ProcessProbeError({ message: error instanceof Error ? error.message : String(error), cause: error }),
  }).pipe(Effect.catchTag("ProcessProbeError", (probe) => {
    const error = probe.cause;
    if (error && typeof error === "object" && "code" in error) {
      if (error.code === "ESRCH") return Effect.succeed(false);
      if (error.code === "EPERM") return Effect.succeed(true);
    }
    return Effect.fail(probe);
  }));

export class LocalProcessExecutor implements WorkerExecutor {
  readonly #entries = new Map<string, LocalEntry>();
  readonly #isPidAlive: (pid: number) => Effect.Effect<boolean, ProcessProbeError | Rejected>;
  readonly #deadProcessCollectDeadlineMs: number;

  constructor(options: LocalProcessExecutorOptions = {}) {
    const injected = options.isPidAlive;
    this.#isPidAlive = injected ? (pid) => fromSync(() => injected(pid)) : probePid;
    this.#deadProcessCollectDeadlineMs = options.deadProcessCollectDeadlineMs ?? 100;
  }

  submit(task: TaskSpec): Promise<TaskHandle> {
    return runPromise(Effect.gen({ self: this }, function* () {
      const handleId = randomUUID();
      const startedAt = new Date().toISOString();
      const proc = yield* fromSync(() => Bun.spawn(task.command, { cwd: task.cwd, env: task.env, stdout: "pipe", stderr: "pipe" }));
      const entry: LocalEntry = {
        proc,
        stdout: new Response(proc.stdout).text(),
        stderr: new Response(proc.stderr).text(),
        startedAt,
        timedOut: false,
        cancelled: false,
        deadPid: false,
        timer: null,
      };
      if (task.timeoutMs != null) {
        entry.timer = setTimeout(() => { entry.timedOut = true; proc.kill(9); }, task.timeoutMs);
      }
      this.#entries.set(handleId, entry);
      return { executorId: "local-process", handleId, pid: proc.pid, startedAt };
    }));
  }

  poll(handle: TaskHandle): Promise<TaskStatus> {
    return runPromise(Effect.gen({ self: this }, function* () {
      const entry = yield* this.#entry(handle);
      if (entry.proc.exitCode != null) return { state: "exited" } as const;
      if (!(yield* this.#isPidAlive(entry.proc.pid))) {
        entry.deadPid = true;
        return { state: "exited" } as const;
      }
      return { state: "running" } as const;
    }));
  }

  collect(handle: TaskHandle): Promise<TaskOutcome> {
    return runPromise(Effect.gen({ self: this }, function* () {
      const entry = yield* this.#entry(handle);
      const collected = fromPromise(() => Promise.all([entry.stdout, entry.stderr, entry.proc.exited] as const));
      const deadline = Effect.sleep(this.#deadProcessCollectDeadlineMs).pipe(
        Effect.as(["", "Process disappeared before its exit status could be collected", 1] as const),
      );
      const [stdout, stderr, exitCode] = yield* (entry.deadPid ? Effect.raceFirst(collected, deadline) : collected).pipe(
        Effect.ensuring(Effect.sync(() => {
          if (entry.timer) clearTimeout(entry.timer);
          entry.timer = null;
          this.#entries.delete(handle.handleId);
        })),
      );
      return {
        exitCode,
        signal: entry.timedOut || entry.cancelled ? "SIGKILL" : null,
        stdout,
        stderr,
        timedOut: entry.timedOut,
        startedAt: entry.startedAt,
        endedAt: new Date().toISOString(),
      };
    }));
  }

  cancel(handle: TaskHandle): Promise<void> {
    return runPromise(Effect.gen({ self: this }, function* () {
      const entry = yield* this.#entry(handle);
      entry.cancelled = true;
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      entry.proc.kill(9);
      this.#entries.delete(handle.handleId);
    }));
  }

  #entry(handle: TaskHandle): Effect.Effect<LocalEntry, UnknownTaskHandleError> {
    if (handle.executorId !== "local-process") {
      return Effect.fail(new UnknownTaskHandleError({ message: `Unknown executor: ${handle.executorId}` }));
    }
    const entry = this.#entries.get(handle.handleId);
    return entry
      ? Effect.succeed(entry)
      : Effect.fail(new UnknownTaskHandleError({ message: `Unknown local process handle: ${handle.handleId}` }));
  }
}
