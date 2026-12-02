import { isGameBuildCommand, remoteBuildsEnabled, runBuildCommand } from "@server/core/validation/build/execution.js";
import { Schema } from "effect"

export const CommandResult = Schema.Struct({
  exitCode: Schema.mutableKey(Schema.Number),
  stdout: Schema.mutableKey(Schema.String),
  stderr: Schema.mutableKey(Schema.String)
})
export type CommandResult = typeof CommandResult.Type

export const RunCommandOptions = Schema.Struct({
  env: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.UndefinedOr(Schema.String))))),
  timeoutMs: Schema.mutableKey(Schema.optionalKey(Schema.Number))
})
export type RunCommandOptions = typeof RunCommandOptions.Type

// TODO(port:A-FN): runCommand: it returns `runBuildCommand(repoRoot, command, options)`, which may be a Promise
export async function runCommand(repoRoot: string, command: string[], options: RunCommandOptions = {}): Promise<CommandResult> {
  if (remoteBuildsEnabled() && isGameBuildCommand(command)) return runBuildCommand(repoRoot, command, options);
  let timedOut = false;
  const timeoutArmed = Boolean(options.timeoutMs && options.timeoutMs > 0);
  // Detach only when a timeout can fire: the kill must reach the whole process
  // group (ninja's children inherit our pipes), but an unconditionally detached
  // child would survive a SIGINT to the server.
  const proc = Bun.spawn(command, {
    cwd: repoRoot,
    detached: timeoutArmed,
    env: options.env ? { ...Bun.env, ...options.env } : Bun.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeout =
    timeoutArmed
      ? setTimeout(() => {
          timedOut = true;
          try {
            process.kill(-proc.pid, "SIGKILL");
          } catch {
            proc.kill(9);
          }
        }, options.timeoutMs)
      : null;
  const stdoutPromise = new Response(proc.stdout).text();
  const stderrPromise = new Response(proc.stderr).text();
  try {
    const [stdout, stderr, exitCode] = await Promise.all([stdoutPromise, stderrPromise, proc.exited]);
    if (!timedOut) return { exitCode, stdout, stderr };
    const timeoutSeconds = Math.round((options.timeoutMs ?? 0) / 1000);
    return {
      exitCode: 124,
      stdout,
      stderr: `${stderr}${stderr.endsWith("\n") || !stderr ? "" : "\n"}Command timed out after ${timeoutSeconds}s: ${command.join(" ")}`,
    };
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

// TODO(port:A-FN): runCommandStreaming: convertible: no await or throw in try, no runner in reach, no returned Promise
/**
 * Like runCommand, but emits each output chunk as it arrives while still
 * collecting the full result. Long builds stay observable (the dashboard
 * streams child stderr live) instead of going silent until exit.
 */
export async function runCommandStreaming(
  repoRoot: string,
  command: string[],
  onOutput: (chunk: string, stream: "stdout" | "stderr") => void,
): Promise<CommandResult> {
  if (remoteBuildsEnabled() && isGameBuildCommand(command)) {
    onOutput("Starting game build in Daytona\n", "stderr");
    const result = await runBuildCommand(repoRoot, command);
    if (result.stdout) onOutput(result.stdout, "stdout");
    if (result.stderr) onOutput(result.stderr, "stderr");
    return result;
  }
  const proc = Bun.spawn(command, {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  // TODO(port:A-CALLBACK): collect: it uses `for await`
  const collect = async (stream: ReadableStream<Uint8Array>, name: "stdout" | "stderr"): Promise<string> => {
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    for await (const chunk of stream) {
      const value = decoder.decode(chunk, { stream: true });
      if (!value) continue;
      chunks.push(value);
      onOutput(value, name);
    }
    const tail = decoder.decode();
    if (tail) {
      chunks.push(tail);
      onOutput(tail, name);
    }
    return chunks.join("");
  };
  const [stdout, stderr, exitCode] = await Promise.all([collect(proc.stdout, "stdout"), collect(proc.stderr, "stderr"), proc.exited]);
  return { exitCode, stdout, stderr };
}
