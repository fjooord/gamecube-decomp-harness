import { type BuildTaskFailure, executeBuildTaskEffect, isGameBuildCommand, remoteBuildsEnabledEffect } from "@server/core/validation/build/execution.js";
import { Effect, Schema } from "effect";
import { fromPromise, fromSync, type Rejected, runPromise } from "@server/core/shared/run";

export const CommandResult = Schema.Struct({
  exitCode: Schema.mutableKey(Schema.Number),
  stdout: Schema.mutableKey(Schema.String),
  stderr: Schema.mutableKey(Schema.String),
});
export type CommandResult = typeof CommandResult.Type;

/** How runCommandEffect fails: the child could not run (Rejected), or the remote game build failed. */
export type RunCommandFailure = Rejected | BuildTaskFailure;

export interface RunCommandOptions {
  env?: Record<string, string | undefined> | undefined;
  timeoutMs?: number | undefined;
}

/** True when the command is a game build that runs remotely (core/validation owns the remote build). */
const remoteGameBuild = (command: string[]) =>
  remoteBuildsEnabledEffect.pipe(Effect.map((remote) => remote && isGameBuildCommand(command)));

/** Run a game build command in a Daytona build sandbox (remote builds are on). */
const remoteCommand = (repoRoot: string, command: string[], options: RunCommandOptions = {}) =>
  executeBuildTaskEffect<CommandResult>(repoRoot, { kind: "command", input: { command, options } });

/** Kill the whole process group (ninja's children inherit our pipes), or the child alone when that fails. */
function killGroup(proc: Bun.Subprocess): void {
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch {
    proc.kill(9);
  }
}

export const runCommandEffect = Effect.fn("runCommand")(function* (
  repoRoot: string,
  command: string[],
  options: RunCommandOptions = {},
) {
  if (yield* remoteGameBuild(command)) return yield* remoteCommand(repoRoot, command, options);
  let timedOut = false;
  const timeoutArmed = Boolean(options.timeoutMs && options.timeoutMs > 0);
  // Detach only when a timeout can fire: the kill must reach the whole process
  // group, but an unconditionally detached child would survive a SIGINT to the server.
  const proc = yield* fromSync(() =>
    Bun.spawn(command, {
      cwd: repoRoot,
      detached: timeoutArmed,
      env: options.env ? { ...Bun.env, ...options.env } : Bun.env,
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  const timeout = timeoutArmed
    ? setTimeout(() => {
        timedOut = true;
        killGroup(proc);
      }, options.timeoutMs)
    : null;
  const [stdout, stderr, exitCode] = yield* fromPromise(() =>
    Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
  ).pipe(Effect.ensuring(Effect.sync(() => (timeout ? clearTimeout(timeout) : undefined))));
  if (!timedOut) return { exitCode, stdout, stderr } satisfies CommandResult;
  const timeoutSeconds = Math.round((options.timeoutMs ?? 0) / 1000);
  return {
    exitCode: 124,
    stdout,
    stderr: `${stderr}${stderr.endsWith("\n") || !stderr ? "" : "\n"}Command timed out after ${timeoutSeconds}s: ${command.join(" ")}`,
  } satisfies CommandResult;
});

export function runCommand(repoRoot: string, command: string[], options: RunCommandOptions = {}): Promise<CommandResult> {
  return runPromise(runCommandEffect(repoRoot, command, options));
}

/** Collect a child stream, emitting each decoded chunk as it arrives. */
const collect = (stream: ReadableStream<Uint8Array>, onChunk: (value: string) => void) =>
  fromPromise(async () => {
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    for await (const chunk of stream) {
      const value = decoder.decode(chunk, { stream: true });
      if (!value) continue;
      chunks.push(value);
      onChunk(value);
    }
    const tail = decoder.decode();
    if (tail) {
      chunks.push(tail);
      onChunk(tail);
    }
    return chunks.join("");
  });

/**
 * Like runCommand, but emits each output chunk as it arrives while still
 * collecting the full result. Long builds stay observable (the dashboard
 * streams child stderr live) instead of going silent until exit.
 */
export function runCommandStreaming(
  repoRoot: string,
  command: string[],
  onOutput: (chunk: string, stream: "stdout" | "stderr") => void,
): Promise<CommandResult> {
  return runPromise(
    Effect.gen(function* () {
      if (yield* remoteGameBuild(command)) {
        onOutput("Starting game build in Daytona\n", "stderr");
        const result = yield* remoteCommand(repoRoot, command);
        if (result.stdout) onOutput(result.stdout, "stdout");
        if (result.stderr) onOutput(result.stderr, "stderr");
        return result;
      }
      const proc = yield* fromSync(() => Bun.spawn(command, { cwd: repoRoot, stdout: "pipe", stderr: "pipe" }));
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collect(proc.stdout, (value) => onOutput(value, "stdout")),
          collect(proc.stderr, (value) => onOutput(value, "stderr")),
          fromPromise(() => proc.exited),
        ],
        { concurrency: "unbounded" },
      );
      return { exitCode, stdout, stderr } satisfies CommandResult;
    }),
  );
}
