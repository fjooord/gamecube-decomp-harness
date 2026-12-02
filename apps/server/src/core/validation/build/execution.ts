import type { CommandResult, RunCommandOptions } from "@server/infrastructure/shell/run-command.js";
import { Config, Data, Effect, Option, Schema } from "effect"
import { fromPromise, type Rejected, runPromise, runSync } from "@server/core/shared/run";
import type { GameConfigError } from "@server/core/game-registry/errors.js";
import type { DaytonaBuildError, RemoteBuildFailure } from "./daytona.js";

/** ORCH_BUILD_EXECUTION names no known build mode. */
export class BuildExecutionModeError extends Data.TaggedError("BuildExecutionModeError")<{ readonly message: string }> {}

/** Host game builds use Daytona. Local execution is an explicit development override. */
export const remoteBuildsEnabledEffect: Effect.Effect<boolean, BuildExecutionModeError | Config.ConfigError> = Effect.gen(function* () {
  const mode = Option.getOrElse(yield* Config.option(Config.String("ORCH_BUILD_EXECUTION")), () => "daytona");
  if (mode !== "daytona" && mode !== "local") return yield* new BuildExecutionModeError({ message: `Invalid ORCH_BUILD_EXECUTION: ${mode}` });
  return mode === "daytona";
});

/** Host game builds use Daytona. Local execution is an explicit development override. */
export function remoteBuildsEnabled(): boolean {
  return runSync(remoteBuildsEnabledEffect);
}

/** `steering`: one `steering_check.py` call (backfill, sandbox placement) behind the IR-oracle clang probe; see `daytona.ts`. */
export const BuildTaskKind = Schema.Literals(["report", "ci", "precommit", "autofix", "object", "unit-snapshot", "qa", "command", "report-changes", "format-check", "format-apply", "symbol-check", "steering"])
export type BuildTaskKind = typeof BuildTaskKind.Type
export const BuildTask = Schema.Struct({
  kind: Schema.mutableKey(BuildTaskKind),
  input: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))
})
export type BuildTask = typeof BuildTask.Type
/** Where a `steering` task's host inputs land in the build sandbox: the game's policy and lessons, and per-call files (`input.uploads`). */
export const REMOTE_STEERING_INPUTS = "/tmp/steering-inputs";

/**
 * Runs one build task in a Daytona build sandbox. `options.signal` aborts the
 * build: it rejects at once and its sandbox is deleted. The sandbox runner is
 * loaded lazily, so a host that never builds never loads the provider.
 */
/** How a build task fails. Named here, so a caller that imports this module lazily does not make a type cycle. */
export type BuildTaskFailure = BuildExecutionModeError | Config.ConfigError | DaytonaBuildError | GameConfigError | Rejected | RemoteBuildFailure;

export const executeBuildTaskEffect = <T>(repoRoot: string, task: BuildTask, options: { signal?: AbortSignal } = {}): Effect.Effect<T, BuildTaskFailure> =>
  fromPromise(() => import("./daytona.js")).pipe(
    Effect.flatMap(({ executeDaytonaBuildEffect }) => executeDaytonaBuildEffect<T>(repoRoot, task, options.signal ? { signal: options.signal } : {})),
  );

/** `options.signal` aborts the build: it rejects at once and its sandbox is deleted. */
export function executeBuildTask<T>(repoRoot: string, task: BuildTask, options: { signal?: AbortSignal } = {}): Promise<T> {
  return runPromise(executeBuildTaskEffect<T>(repoRoot, task, options));
}

/** A game build command: in a Daytona build sandbox, or on the host under the local override. */
export const runBuildCommandEffect = (repoRoot: string, command: string[], options: RunCommandOptions = {}) =>
  Effect.gen(function* () {
    if (yield* remoteBuildsEnabledEffect) return yield* executeBuildTaskEffect<CommandResult>(repoRoot, { kind: "command", input: { command, options } });
    const { runCommandEffect } = yield* fromPromise(() => import("@server/infrastructure/shell/run-command.js"));
    return yield* runCommandEffect(repoRoot, command, options);
  });

export function runBuildCommand(repoRoot: string, command: string[], options: RunCommandOptions = {}): Promise<CommandResult> {
  return runPromise(runBuildCommandEffect(repoRoot, command, options));
}

/** Guard legacy generic runners as well as explicitly routed build operations. */
export function isGameBuildCommand(command: string[]): boolean {
  const executable = command[0]?.split("/").at(-1) ?? "";
  if (/^(ninja|make|cmake|mwcc(?:ppc)?(?:\.exe)?|objdiff-cli|dtk|pre-commit)$/.test(executable)) return true;
  if (/^python[23]?$/.test(executable)) return command.slice(1).some(arg => arg.split("/").at(-1) === "configure.py");
  if (/^(sh|bash|zsh)$/.test(executable) && command.some(arg => /^-[a-z]*c[a-z]*$/.test(arg))) {
    return /(?:^|[\s/;&|])(ninja|make|cmake|objdiff-cli|dtk|pre-commit|configure\.py)(?:\s|$)/.test(command.slice(1).join(" "));
  }
  if (executable === "env") return isGameBuildCommand(command.slice(1).filter(arg => !arg.includes("=")));
  return false;
}
