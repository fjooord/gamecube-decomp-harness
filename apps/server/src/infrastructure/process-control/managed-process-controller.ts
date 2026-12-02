import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { uiLog } from "@server/infrastructure/logging/ui-log";
import { Data, Effect, Schema } from "effect";
import { fromPromise, runPromise, runSync } from "@server/core/shared/run";

export const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
export type JsonObject = typeof JsonObject.Type

const GRACEFUL_STOP_TIMEOUT_MS = 35_000;

export const CliResult = Schema.Struct({
  exitCode: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  stdout: Schema.mutableKey(Schema.String),
  stderr: Schema.mutableKey(Schema.String)
})
export type CliResult = typeof CliResult.Type

export const ManagedProcessGame = Schema.Struct({
  graphDbPath: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  id: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  gameId: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  repoRoot: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  stateDir: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type ManagedProcessGame = typeof ManagedProcessGame.Type

export interface ManagedProcess {
  child: ChildProcess;
  command: string[];
  endedAt?: string | undefined;
  envOverrides?: JsonObject | undefined;
  exitCode?: number | null | undefined;
  graphDbPath?: string | undefined;
  name: string;
  pid: number;
  pidFilePath: string;
  game?: JsonObject | null | undefined;
  repoRoot?: string | undefined;
  signal?: NodeJS.Signals | null | undefined;
  startedAt: string;
  state: "running" | "stopping" | "exited";
  stateDir?: string | undefined;
  stderrPath: string;
  stdoutPath: string;
}

export const ProcessStatusInput = Schema.Struct({
  operation: Schema.mutableKey(Schema.NullOr(JsonObject)),
  game: Schema.mutableKey(Schema.NullOr(ManagedProcessGame)),
  stateDir: Schema.mutableKey(Schema.String)
})
export type ProcessStatusInput = typeof ProcessStatusInput.Type

export const StartManagedInput = Schema.Struct({
  command: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  env: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.String)))),
  name: Schema.mutableKey(Schema.String),
  game: Schema.mutableKey(Schema.NullOr(ManagedProcessGame)),
  stateDir: Schema.mutableKey(Schema.String)
})
export type StartManagedInput = typeof StartManagedInput.Type

export interface StopManagedInput {
  name: string;
  game: ManagedProcessGame | null;
  recoverClaims?: boolean;
  recoveryCommand?: string[] | null;
  runCommand: (command: string[]) => Promise<CliResult>;
  stateDir: string;
}

export interface ManagedProcessControllerDeps {
  packageRoot: string;
  gameToSummary: (game: ManagedProcessGame) => JsonObject;
}

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function intValue(value: unknown, fallback: number, min = 0): number {
  const parsed = Math.trunc(typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : fallback);
  return Math.max(min, Number.isFinite(parsed) ? parsed : fallback);
}

function readJsonObject(path: string): JsonObject {
  try {
    if (!path || !existsSync(path)) return {};
    return asObject(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return {};
  }
}

function processGroupAlive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}

/** A liveness probe (kill 0) failed for a reason other than "no such process", such as EPERM. */
export class ProcessProbeError extends Data.TaggedError("ProcessProbeError")<{ readonly message: string; readonly cause: unknown }> {}

const errnoCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;

/** True when a signal-0 probe reaches the target; false when no such process exists. */
const probe = (target: number) =>
  Effect.try({
    try: () => process.kill(target, 0),
    catch: (cause) => new ProcessProbeError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
  }).pipe(
    Effect.catchTag("ProcessProbeError", (error) =>
      errnoCode(error.cause) === "ESRCH" ? Effect.succeed(false) : Effect.fail(error)),
  );

function processGroupProvablyAlive(pid: number): boolean {
  return runSync(
    Effect.gen(function* () {
      return (yield* probe(-pid)) || (yield* probe(pid));
    }),
  );
}

/** Send a signal to a process group; a failure is logged, never raised (the group may be gone). */
const signalGroup = (pid: number, signal: NodeJS.Signals, onSent?: string) =>
  Effect.try({
    try: () => process.kill(-pid, signal),
    catch: (cause) => new ProcessProbeError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
  }).pipe(
    Effect.tap(() => Effect.sync(() => (onSent ? uiLog("ui", onSent) : undefined))),
    Effect.catchTag("ProcessProbeError", (error) => Effect.sync(() => uiLog("stderr", `${signal} failed: ${error.message}`))),
  );

function waitForProcessGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const started = Date.now();
  return new Promise((resolveWait) => {
    const tick = (): void => {
      if (!processGroupAlive(pid)) return resolveWait(true);
      if (Date.now() - started >= timeoutMs) return resolveWait(false);
      setTimeout(tick, 200);
    };
    tick();
  });
}

function waitForExit(proc: ManagedProcess, timeoutMs: number): Promise<boolean> {
  if (proc.state === "exited") return Promise.resolve(true);
  return new Promise((resolveWait) => {
    const timeout = setTimeout(() => resolveWait(false), timeoutMs);
    proc.child.once("exit", () => {
      clearTimeout(timeout);
      resolveWait(true);
    });
  });
}

function savedCommand(saved: JsonObject | undefined): string[] {
  return Array.isArray(saved?.command) ? saved.command.map((item) => String(item)) : [];
}

export class ManagedProcessController {
  private managed: ManagedProcess | null = null;

  constructor(private readonly deps: ManagedProcessControllerDeps) {}

  pidFilePath(stateDir: string, name: string): string {
    return resolve(stateDir, "ui-processes", `${name}.json`);
  }

  writeProcessFile(proc: ManagedProcess): void {
    mkdirSync(dirname(proc.pidFilePath), { recursive: true });
    writeFileSync(
      proc.pidFilePath,
      JSON.stringify(
        {
          name: proc.name,
          pid: proc.pid,
          processGroup: proc.pid ? -proc.pid : null,
          killCommand: proc.pid ? `kill -TERM -${proc.pid}` : null,
          state: proc.state,
          startedAt: proc.startedAt,
          endedAt: proc.endedAt ?? null,
          exitCode: proc.exitCode ?? null,
          signal: proc.signal ?? null,
          command: proc.command,
          envOverrides: proc.envOverrides ?? {},
          game: proc.game ?? null,
          gameId: stringValue(proc.game?.id),
          repoRoot: proc.repoRoot ?? null,
          stateDir: proc.stateDir ?? null,
          graphDbPath: proc.graphDbPath ?? null,
          stdoutPath: proc.stdoutPath,
          stderrPath: proc.stderrPath,
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  updateSavedProcessFile(stateDir: string, name: string, updates: JsonObject): string {
    const path = this.pidFilePath(stateDir, name);
    const current = readJsonObject(path);
    const pid = intValue(updates.pid ?? current.pid, 0, 0);
    const record = {
      ...current,
      ...updates,
      name,
      pid,
      processGroup: pid ? -pid : null,
      killCommand: pid ? `kill -TERM -${pid}` : null,
    };
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(record, null, 2), "utf8");
    return path;
  }

  savedProcessRecords(stateDir: string): JsonObject[] {
    const dir = resolve(stateDir, "ui-processes");
    try {
      if (!existsSync(dir)) return [];
      return Array.from(new Bun.Glob("*.json").scanSync({ cwd: dir }))
        .map((file) => {
          const path = resolve(dir, file);
          const record = readJsonObject(path);
          const pid = intValue(record.pid, 0, 0);
          return {
            ...record,
            path,
            alive: pid > 0 && processGroupAlive(pid),
          } as JsonObject;
        })
        .sort((a, b) => stringValue(b.startedAt).localeCompare(stringValue(a.startedAt)));
    } catch {
      return [];
    }
  }

  status(input: ProcessStatusInput): JsonObject {
    const { operation, game, stateDir } = input;
    const knownProcesses = this.savedProcessRecords(stateDir);
    const activeSaved = knownProcesses.find((record) => {
      if (record.alive !== true) return false;
      if (!game) return true;
      const savedGame = asObject(record.game);
      const savedGameId = stringValue(record.gameId, stringValue(savedGame.id, stringValue(savedGame.gameId)));
      const gameId = stringValue(game.gameId, stringValue(game.id));
      return !gameId || savedGameId === gameId || stringValue(record.name) === "melee-live";
    });
    const managedRunning = this.managed?.state === "running" || this.managed?.state === "stopping";
    const savedPid = intValue(activeSaved?.pid, 0, 0);
    const activeProcess = this.managed ?? activeSaved ?? null;
    const activeState = this.managed?.state ?? stringValue(activeSaved?.state, activeSaved ? "running" : "idle");
    const activeCommand = this.managed?.command ?? savedCommand(activeSaved);
    const activeRepoRoot = this.managed?.repoRoot ?? stringValue(activeSaved?.repoRoot, game?.repoRoot ?? "");
    const activeGraphDbPath = this.managed?.graphDbPath ?? stringValue(activeSaved?.graphDbPath, game?.graphDbPath ?? "");
    return {
      game: game ? this.deps.gameToSummary(game) : null,
      running: Boolean(managedRunning || activeSaved),
      state: activeState,
      name: stringValue(activeProcess?.name, "") || null,
      pid: this.managed?.pid ?? (savedPid || null),
      processGroup: this.managed?.pid ? -this.managed.pid : savedPid ? -savedPid : null,
      killCommand: this.managed?.pid ? `kill -TERM -${this.managed.pid}` : savedPid ? `kill -TERM -${savedPid}` : null,
      pidFilePath: this.managed?.pidFilePath ?? stringValue(activeSaved?.path) ?? null,
      startedAt: stringValue(activeProcess?.startedAt) || null,
      endedAt: activeProcess?.endedAt ?? null,
      exitCode: activeProcess?.exitCode ?? null,
      signal: activeProcess?.signal ?? null,
      command: activeCommand,
      envOverrides: this.managed?.envOverrides ?? asObject(activeSaved?.envOverrides),
      repoRoot: activeRepoRoot || null,
      stateDir: this.managed?.stateDir ?? stringValue(activeSaved?.stateDir, stateDir),
      graphDbPath: activeGraphDbPath || null,
      stdoutPath: this.managed?.stdoutPath ?? (stringValue(activeSaved?.stdoutPath) || null),
      stderrPath: this.managed?.stderrPath ?? (stringValue(activeSaved?.stderrPath) || null),
      knownProcesses,
      operation,
    };
  }

  hasActiveProcess(stateDir: string): { active: boolean; name: string } {
    const activeManaged = this.managed?.state === "running" || this.managed?.state === "stopping";
    const activeSaved = this.savedProcessRecords(stateDir).find((record) => record.alive === true);
    return {
      active: Boolean(activeManaged || activeSaved),
      name: stringValue(activeSaved?.name, this.managed?.name ?? "managed process"),
    };
  }

  hasActiveLeaseProcess(stateDir: string, leaseId: string): { active: boolean; name: string } {
    const commandHoldsLease = (command: string[]): boolean =>
      command.some((arg, index) => arg === "--lease-id" && command[index + 1] === leaseId);
    const managedActive = this.managed?.state === "running" || this.managed?.state === "stopping";
    if (managedActive && commandHoldsLease(this.managed?.command ?? [])) {
      return { active: true, name: this.managed?.name ?? "managed process" };
    }
    const processDir = resolve(stateDir, "ui-processes");
    if (!existsSync(processDir)) return { active: false, name: "managed process" };
    const saved = Array.from(new Bun.Glob("*.json").scanSync({ cwd: processDir }))
      .map((file) => {
        const record = asObject(JSON.parse(readFileSync(resolve(processDir, file), "utf8")));
        const pid = intValue(record.pid, 0, 0);
        return { ...record, alive: pid > 0 && processGroupProvablyAlive(pid) } as JsonObject & { alive: boolean };
      })
      .find((record) => record.alive && commandHoldsLease(savedCommand(record)));
    return { active: Boolean(saved), name: stringValue(saved?.name, "managed process") };
  }

  spawn(input: StartManagedInput): ManagedProcess {
    const { command, env, name, game, stateDir } = input;
    const envOverrides = env && Object.keys(env).length > 0 ? env : undefined;
    const processDir = resolve(stateDir, "ui-processes");
    mkdirSync(processDir, { recursive: true });
    const stdoutPath = resolve(processDir, `${name}.stdout.log`);
    const stderrPath = resolve(processDir, `${name}.stderr.log`);
    const stdoutFd = openSync(stdoutPath, "a");
    const stderrFd = openSync(stderrPath, "a");
    const child = spawn(command[0] ?? "bun", command.slice(1), {
      cwd: this.deps.packageRoot,
      detached: true,
      env: { ...process.env, ...(envOverrides ?? {}) },
      argv0: `orch-${name}`,
      stdio: ["ignore", stdoutFd, stderrFd],
    });
    closeSync(stdoutFd);
    closeSync(stderrFd);
    const pid = child.pid ?? 0;
    const proc: ManagedProcess = {
      child,
      command,
      envOverrides,
      graphDbPath: game?.graphDbPath,
      name,
      pid,
      pidFilePath: this.pidFilePath(stateDir, name),
      game: game ? this.deps.gameToSummary(game) : null,
      repoRoot: game?.repoRoot,
      stderrPath,
      startedAt: new Date().toISOString(),
      state: "running",
      stateDir,
      stdoutPath,
    };
    this.managed = proc;
    this.writeProcessFile(proc);
    child.on("exit", (code, signal) => {
      proc.state = "exited";
      proc.exitCode = code;
      proc.signal = signal;
      proc.endedAt = new Date().toISOString();
      this.writeProcessFile(proc);
      uiLog("ui", `process exited code=${code ?? "null"} signal=${signal ?? "null"}`);
    });
    uiLog("ui", `started ${name} pid=${pid}: ${command.join(" ")}`);
    return proc;
  }

  stop(input: StopManagedInput): Promise<JsonObject> {
    return runPromise(this.stopEffect(input));
  }

  private stopEffect(input: StopManagedInput) {
    const controller = this;
    return Effect.gen(function* () {
      const { name, game, recoveryCommand, runCommand, stateDir } = input;
      const managed = controller.managed;
      if (managed && managed.state !== "exited") {
        managed.state = "stopping";
        controller.writeProcessFile(managed);
        uiLog("ui", "stop requested");
        if (managed.pid) yield* signalGroup(managed.pid, "SIGTERM");
        const graceful = yield* fromPromise(() => waitForExit(managed, GRACEFUL_STOP_TIMEOUT_MS));
        if (!graceful && managed.pid) {
          yield* signalGroup(managed.pid, "SIGKILL", "sent SIGKILL to process group");
          yield* fromPromise(() => waitForExit(managed, 2000));
        }
      } else {
        const saved = controller.savedProcessRecords(stateDir).find((record) => stringValue(record.name) === name);
        const pid = intValue(saved?.pid, 0, 0);
        if (!pid || saved?.alive !== true) {
          return { stopped: false, reason: "not_running", process: controller.status({ operation: null, game, stateDir }) } satisfies JsonObject;
        }
        controller.updateSavedProcessFile(stateDir, name, { state: "stopping", pid });
        uiLog("ui", `stop requested for saved process ${name} pid=${pid}`);
        yield* signalGroup(pid, "SIGTERM");
        let exited = yield* fromPromise(() => waitForProcessGroupExit(pid, GRACEFUL_STOP_TIMEOUT_MS));
        let signal = "SIGTERM";
        if (!exited) {
          yield* signalGroup(pid, "SIGKILL", `sent SIGKILL to saved process group ${pid}`);
          signal = "SIGKILL";
          exited = yield* fromPromise(() => waitForProcessGroupExit(pid, 2000));
        }
        const endedAt = exited ? new Date().toISOString() : null;
        controller.updateSavedProcessFile(stateDir, name, { state: exited ? "exited" : "stopping", endedAt, signal });
      }

      let recovery: JsonObject | null = null;
      if (recoveryCommand && input.recoverClaims !== false) {
        const result = yield* fromPromise(() => runCommand(recoveryCommand));
        recovery = { command: recoveryCommand, ...result };
        uiLog("ui", `recover-claims exit=${result.exitCode}`);
      }
      return { stopped: true, recovery, process: controller.status({ operation: null, game, stateDir }) } satisfies JsonObject;
    });
  }
}

export function createManagedProcessController(deps: ManagedProcessControllerDeps): ManagedProcessController {
  return new ManagedProcessController(deps);
}
