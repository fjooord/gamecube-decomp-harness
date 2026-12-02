import { spawn } from "node:child_process";
import { uiLog } from "@server/infrastructure/logging/ui-log";
import { isGameBuildCommand, remoteBuildsEnabled, runBuildCommand } from "@server/core/validation/build/execution.js";
import { Data, Effect, Schema } from "effect";
import { fromPromise, fromSync, runPromise } from "@server/core/shared/run";

export const CliResult = Schema.Struct({
  exitCode: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  stdout: Schema.mutableKey(Schema.String),
  stderr: Schema.mutableKey(Schema.String)
})
export type CliResult = typeof CliResult.Type

export interface UiCommandRunner {
  outputTail: (textValue: string, maxLength?: number) => string;
  runCli: (command: string[], cwd?: string) => Promise<CliResult>;
  runGit: (repoRoot: string, args: string[], options?: { check?: boolean; failureHint?: string }) => Promise<CliResult>;
}

export const UiCommandRunnerDeps = Schema.Struct({
  packageRoot: Schema.mutableKey(Schema.String)
})
export type UiCommandRunnerDeps = typeof UiCommandRunnerDeps.Type

export function outputTail(textValue: string, maxLength = 2000): string {
  if (textValue.length <= maxLength) return textValue;
  return `...${textValue.slice(textValue.length - maxLength)}`;
}

/** A checked git command exited non-zero. */
export class GitCommandError extends Data.TaggedError("GitCommandError")<{ readonly message: string; readonly result: CliResult }> {}

/** Run a child, streaming its output to the UI log, and resolve when it closes. */
const spawnCli = (command: string[], cwd: string) =>
  fromPromise(
    () =>
      new Promise<CliResult>((resolveResult) => {
        const child = spawn(command[0] ?? "bun", command.slice(1), {
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const stdoutChunks: string[] = [];
        const stderrChunks: string[] = [];
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk) => {
          const value = String(chunk);
          stdoutChunks.push(value);
          uiLog("stdout", value);
        });
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk) => {
          const value = String(chunk);
          stderrChunks.push(value);
          uiLog("stderr", value);
        });
        child.on("close", (exitCode) => resolveResult({ exitCode, stdout: stdoutChunks.join(""), stderr: stderrChunks.join("") }));
      }),
  );

export function createUiCommandRunner(deps: UiCommandRunnerDeps): UiCommandRunner {
  const runCliEffect = Effect.fn("runCli")(function* (command: string[], cwd: string = deps.packageRoot) {
    // core/validation (a later slice) owns the remote game build.
    if (yield* fromSync(() => remoteBuildsEnabled() && isGameBuildCommand(command))) {
      const result: CliResult = yield* fromPromise(() => runBuildCommand(cwd, command));
      if (result.stdout) uiLog("stdout", result.stdout);
      if (result.stderr) uiLog("stderr", result.stderr);
      return result;
    }
    return yield* spawnCli(command, cwd);
  });

  const runGitEffect = Effect.fn("runGit")(function* (
    repoRoot: string,
    args: string[],
    options: { check?: boolean; failureHint?: string } = {},
  ) {
    const result = yield* runCliEffect(["git", ...args], repoRoot);
    if (options.check !== false && result.exitCode !== 0) {
      return yield* new GitCommandError({
        message: `${options.failureHint ?? `git ${args.join(" ")} failed`} (${result.exitCode}): ${outputTail(result.stderr || result.stdout, 4000)}`,
        result,
      });
    }
    return result;
  });

  return {
    outputTail,
    runCli: (command, cwd) => runPromise(runCliEffect(command, cwd)),
    runGit: (repoRoot, args, options) => runPromise(runGitEffect(repoRoot, args, options)),
  };
}
