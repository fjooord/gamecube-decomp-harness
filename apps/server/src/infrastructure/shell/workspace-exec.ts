import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { SandboxHandle } from "@server/core/job-queue/sandbox";
import type { CommandResult, RunCommandOptions } from "./run-command.js";
import { Effect } from "effect";
import { fromPromise, runPromise } from "@server/core/shared/run";

export const DEFAULT_SANDBOX_WORKSPACE_TIMEOUT_MS = 30 * 60_000;

export type WorkspaceExecOptions = RunCommandOptions;

export interface WorkspaceExec {
  exec(command: string[], options?: WorkspaceExecOptions): Promise<CommandResult>;
  captureGitDiff(paths: string[], outputPath: string): Promise<CommandResult>;
}

export interface SandboxWorkspaceExecOptions {
  defaultTimeoutMs?: number | undefined;
}

function sandboxEnv(env: RunCommandOptions["env"]): Record<string, string> | undefined {
  if (!env) return undefined;
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

function positiveTimeout(timeoutMs: number | undefined, fallback: number): number {
  return timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : fallback;
}

export function sandboxWorkspaceExec(
  handle: SandboxHandle,
  workspaceRoot: string,
  options: SandboxWorkspaceExecOptions = {},
): WorkspaceExec {
  const defaultTimeoutMs = positiveTimeout(
    options.defaultTimeoutMs,
    DEFAULT_SANDBOX_WORKSPACE_TIMEOUT_MS,
  );
  const execEffect = (command: string[], commandOptions: WorkspaceExecOptions = {}) => {
    const env = sandboxEnv(commandOptions.env);
    return fromPromise(() =>
      handle.exec(command, {
        cwd: workspaceRoot,
        ...(env === undefined ? {} : { env }),
        timeoutMs: positiveTimeout(commandOptions.timeoutMs, defaultTimeoutMs),
      }),
    );
  };
  const captureGitDiffEffect = Effect.fn("captureGitDiff")(function* (paths: string[], outputPath: string) {
    const remotePath = `/tmp/decomp-orchestrator-evidence-${randomUUID()}.diff`;
    yield* fromPromise(() => handle.writeFile(remotePath, ""));
    const capture = Effect.gen(function* () {
      const result = paths.length > 0
        ? yield* execEffect(["git", "diff", `--output=${remotePath}`, "--", ...paths])
        : { exitCode: 0, stdout: "", stderr: "" };
      yield* fromPromise(() => handle.downloadFile(remotePath, outputPath));
      return { ...result, stdout: yield* fromPromise(() => readFile(outputPath, "utf8")) } satisfies CommandResult;
    });
    // The remote evidence file is removed on every path; a failed rm is ignored.
    return yield* capture.pipe(Effect.ensuring(execEffect(["rm", "-f", remotePath], { timeoutMs: 30_000 }).pipe(Effect.ignore)));
  });
  return {
    exec: (command, commandOptions) => runPromise(execEffect(command, commandOptions)),
    captureGitDiff: (paths, outputPath) => runPromise(captureGitDiffEffect(paths, outputPath)),
  };
}

/** Kept as a plain alias of WorkspaceExec.captureGitDiff, whose Effect body lives in sandboxWorkspaceExec. */
export function captureWorkspaceGitDiff(
  workspaceExec: WorkspaceExec,
  paths: string[],
  outputPath: string,
): Promise<CommandResult> {
  return workspaceExec.captureGitDiff(paths, outputPath);
}
