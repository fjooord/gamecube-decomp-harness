import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { type RunCommandFailure, runCommandEffect } from "@server/infrastructure/shell/run-command.js";
import { fromPromise, reason, type Rejected, runPromise } from "@server/core/shared/run";
import { actionableFailureOutput } from "../failure-output.js";
import { localizeConfigureArgs, parseCiBuildMatrixEffect } from "./workflow.js";
import { executeBuildTaskEffect, remoteBuildsEnabledEffect } from "../build/execution.js";
import { Effect, Exit, Schema } from "effect"

export const CiParityStep = Schema.Struct({
  name: Schema.mutableKey(Schema.String),
  command: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  exitCode: Schema.mutableKey(Schema.Number),
  durationMs: Schema.mutableKey(Schema.Number),
  outputTail: Schema.mutableKey(Schema.String)
})
export type CiParityStep = typeof CiParityStep.Type

export const CiParityResult = Schema.Struct({
  status: Schema.mutableKey(Schema.Literals(["clean", "failed", "error"])),
  modes: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  steps: Schema.mutableKey(Schema.mutable(Schema.Array(CiParityStep))),
  reasons: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  warnings: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))))
})
export type CiParityResult = typeof CiParityResult.Type

export interface CiParityCommandRunner {
  (
    cwd: string,
    command: string[],
    options?: { env?: Record<string, string | undefined> },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export const PreCommitAutofixResult = Schema.Struct({
  status: Schema.mutableKey(Schema.Literals(["finished", "skipped"])),
  reformattedFiles: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  warnings: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  steps: Schema.mutableKey(Schema.mutable(Schema.Array(CiParityStep)))
})
export type PreCommitAutofixResult = typeof PreCommitAutofixResult.Type

type StepOptions = { env?: Record<string, string | undefined> };
type StepResult = { exitCode: number; stdout: string; stderr: string };
/** A step runner inside the Effect: the caller's runner (a Promise), or runCommand's Effect form. */
type StepRunner = (cwd: string, command: string[], options: StepOptions | undefined) => Effect.Effect<StepResult, RunCommandFailure>;

const stepRunner = (runner: CiParityCommandRunner | undefined): StepRunner =>
  runner
    ? (cwd, command, options) => fromPromise(() => runner(cwd, command, options))
    : (cwd, command, options) => runCommandEffect(cwd, command, options ?? {});

const pathExists = (path: string) =>
  fromPromise(() => stat(path)).pipe(Effect.as(true), Effect.orElseSucceed(() => false));

function outputTail(result: { stdout: string; stderr: string }): string {
  const separator = result.stdout && result.stderr && !result.stdout.endsWith("\n") ? "\n" : "";
  return `${result.stdout}${separator}${result.stderr}`.slice(-4_000);
}

/** Runs one step and records it. A runner that cannot run the command records exit -1 and yields null. */
const runStep = (input: {
  cwd: string;
  name: string;
  command: string[];
  steps: CiParityStep[];
  runCommand: StepRunner;
  options?: StepOptions;
}): Effect.Effect<StepResult | null> => Effect.suspend(() => {
  const startedAt = performance.now();
  return input.runCommand(input.cwd, input.command, input.options).pipe(
    Effect.map((result): StepResult | null => {
      input.steps.push({
        name: input.name,
        command: input.command,
        exitCode: result.exitCode,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        outputTail: outputTail(result),
      });
      return result;
    }),
    Effect.catchCause((cause) => Effect.sync(() => {
      const error = reason(cause);
      input.steps.push({
        name: input.name,
        command: input.command,
        exitCode: -1,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        outputTail: error instanceof Error ? error.message.slice(-4_000) : String(error).slice(-4_000),
      });
      return null;
    })),
  );
});

function failedStepReason(name: string, result: { stdout: string; stderr: string }): string {
  const detail = actionableFailureOutput(result);
  return detail ? `${name} failed: ${detail}` : `${name} failed`;
}

function spawnedStepError(name: string, steps: CiParityStep[]): string {
  const detail = steps.at(-1)?.outputTail;
  return detail ? `${name} could not run: ${detail}` : `${name} could not run`;
}

export interface CiParityGateInput {
  worktreeDir: string;
  sha: string;
  modes?: string[];
  runCommand?: CiParityCommandRunner;
}

export const runCiParityGateEffect = (input: CiParityGateInput) => Effect.gen(function* () {
  if (!input.runCommand && (yield* remoteBuildsEnabledEffect)) return yield* executeBuildTaskEffect<CiParityResult>(input.worktreeDir, { kind: "ci", input: { ...input } });
  const modes = input.modes ?? ["link", "test"];
  const result: CiParityResult = { status: "clean", modes, steps: [], reasons: [], warnings: [] };
  const commandRunner = stepRunner(input.runCommand);

  const head = yield* runStep({
    cwd: input.worktreeDir,
    name: "git rev-parse HEAD",
    command: ["git", "-C", input.worktreeDir, "rev-parse", "HEAD"],
    steps: result.steps,
    runCommand: commandRunner,
  });
  if (!head) {
    result.status = "error";
    result.reasons.push(spawnedStepError("git rev-parse HEAD", result.steps));
    return result;
  }
  if (head.exitCode !== 0) {
    result.status = "error";
    result.reasons.push(failedStepReason("git rev-parse HEAD", head));
    return result;
  }
  if (head.stdout.trim() !== input.sha) {
    const gitSwitch = yield* runStep({
      cwd: input.worktreeDir,
      name: "git switch detached SHA",
      command: ["git", "-C", input.worktreeDir, "switch", "--discard-changes", "--detach", input.sha],
      steps: result.steps,
      runCommand: commandRunner,
    });
    if (!gitSwitch) {
      result.status = "error";
      result.reasons.push(spawnedStepError("git switch", result.steps));
      return result;
    }
    if (gitSwitch.exitCode !== 0) {
      result.status = "error";
      result.reasons.push(failedStepReason("git switch", gitSwitch));
      return result;
    }
  }

  const parsed = yield* Effect.exit(
    fromPromise(() => readFile(resolve(input.worktreeDir, ".github/workflows/build.yml"), "utf8")).pipe(
      Effect.flatMap(parseCiBuildMatrixEffect),
    ),
  );
  if (Exit.isFailure(parsed)) {
    const error = reason(parsed.cause);
    result.status = "error";
    result.reasons.push(error instanceof Error ? error.message : String(error));
    return result;
  }
  const matrix = parsed.value;

  const configurePath = resolve(input.worktreeDir, "configure.py");
  if (!(yield* pathExists(configurePath))) {
    result.status = "error";
    result.reasons.push(`configure.py was not found in ${input.worktreeDir}`);
    return result;
  }

  const wrapperPath = (yield* pathExists(resolve(input.worktreeDir, "build/tools/wibo")))
    ? "build/tools/wibo"
    : null;

  for (const mode of modes) {
    const modeArgs = matrix.modes[mode];
    if (!modeArgs) {
      result.status = "error";
      result.reasons.push(`CI workflow does not define the ${mode} mode`);
      continue;
    }
    const configureArgs = [
      ...localizeConfigureArgs([...modeArgs, ...matrix.baseArgs], { wrapperPath }),
      "--build-dir",
      `build-ci/${mode}`,
    ];
    const configure = yield* runStep({
      cwd: input.worktreeDir,
      name: `configure ${mode}`,
      command: ["python3", "configure.py", ...configureArgs],
      steps: result.steps,
      runCommand: commandRunner,
    });
    if (!configure) {
      result.status = "error";
      result.reasons.push(spawnedStepError(`configure ${mode}`, result.steps));
      continue;
    }
    if (configure.exitCode !== 0) {
      if (result.status === "clean") result.status = "failed";
      result.reasons.push(failedStepReason(`configure ${mode}`, configure));
      continue;
    }

    const ninja = yield* runStep({
      cwd: input.worktreeDir,
      name: `ninja ${mode}`,
      command: ["ninja"],
      steps: result.steps,
      runCommand: commandRunner,
    });
    if (!ninja) {
      result.status = "error";
      result.reasons.push(spawnedStepError(`ninja ${mode}`, result.steps));
      continue;
    }
    if (ninja.exitCode !== 0) {
      if (result.status === "clean") result.status = "failed";
      result.reasons.push(failedStepReason(`ninja ${mode}`, ninja));
      continue;
    }

    if (mode !== "link") continue;

    const diff = yield* runStep({
      cwd: input.worktreeDir,
      name: "ninja diff",
      command: ["ninja", "diff"],
      steps: result.steps,
      runCommand: commandRunner,
    });
    if (!diff) {
      result.status = "error";
      result.reasons.push(spawnedStepError("ninja diff", result.steps));
      continue;
    }
    const hasErrorLine = `${diff.stdout}\n${diff.stderr}`.split(/\r?\n/).some((line) => line.includes("ERROR"));
    if (diff.exitCode !== 0 || hasErrorLine) {
      if (result.status === "clean") result.status = "failed";
      if (diff.exitCode !== 0) result.reasons.push(failedStepReason("ninja diff", diff));
      if (hasErrorLine) result.reasons.push("ninja diff reported ERROR lines");
      continue;
    }

    const reportPath = resolve(input.worktreeDir, "build-ci/link/GALE01/report.json");
    if (!(yield* pathExists(reportPath))) {
      result.reasons.push("check_complete skipped: build-ci/link/GALE01/report.json does not exist");
      continue;
    }
    const checkComplete = yield* runStep({
      cwd: input.worktreeDir,
      name: "check_complete link",
      command: ["python3", ".github/scripts/check_complete.py", "build-ci/link/GALE01/report.json"],
      steps: result.steps,
      runCommand: commandRunner,
    });
    if (!checkComplete) {
      result.status = "error";
      result.reasons.push(spawnedStepError("check_complete link", result.steps));
      continue;
    }
    const warningLines = `${checkComplete.stdout}\n${checkComplete.stderr}`
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.includes("::warning::"));
    result.warnings?.push(...warningLines);
    result.reasons.push(...warningLines);
  }

  return result;
});

export function runCiParityGate(input: CiParityGateInput): Promise<CiParityResult> {
  return runPromise(runCiParityGateEffect(input));
}

export interface PreCommitInput {
  worktreeDir: string;
  cacheDir: string;
  runCommand?: CiParityCommandRunner;
}

export const runPreCommitGateEffect = (input: PreCommitInput) => Effect.gen(function* () {
  if (!input.runCommand && (yield* remoteBuildsEnabledEffect)) return yield* executeBuildTaskEffect<CiParityResult>(input.worktreeDir, { kind: "precommit", input: { ...input } });
  const result: CiParityResult = { status: "clean", modes: ["pre-commit"], steps: [], reasons: [] };
  const commandRunner = stepRunner(input.runCommand);

  const probe = yield* runStep({
    cwd: input.worktreeDir,
    name: "pre-commit version",
    command: ["pre-commit", "--version"],
    steps: result.steps,
    runCommand: commandRunner,
  });
  if (!probe || probe.exitCode !== 0) {
    result.status = "error";
    result.reasons.push("pre-commit is not installed; install it (pip install pre-commit) or pass --no-pre-commit-gate");
    return result;
  }

  if (!(yield* pathExists(resolve(input.worktreeDir, "compile_commands.json")))) {
    if (!(yield* pathExists(resolve(input.worktreeDir, "configure.py")))) {
      result.status = "error";
      result.reasons.push(`configure.py was not found in ${input.worktreeDir}`);
      return result;
    }
    const configure = yield* runStep({
      cwd: input.worktreeDir,
      name: "configure compile database",
      command: ["python3", "configure.py"],
      steps: result.steps,
      runCommand: commandRunner,
    });
    if (!configure) {
      result.status = "error";
      result.reasons.push(spawnedStepError("configure compile database", result.steps));
      return result;
    }
    if (configure.exitCode !== 0) {
      result.status = "failed";
      result.reasons.push(failedStepReason("configure compile database", configure));
      return result;
    }
  }

  const preCommit = yield* runStep({
    cwd: input.worktreeDir,
    name: "pre-commit run",
    command: ["pre-commit", "run", "--show-diff-on-failure", "--color=never", "--all-files"],
    steps: result.steps,
    runCommand: commandRunner,
    options: { env: { PRE_COMMIT_HOME: input.cacheDir } },
  });
  if (!preCommit) {
    result.status = "error";
    result.reasons.push(spawnedStepError("pre-commit run", result.steps));
    return result;
  }
  if (preCommit.exitCode === 0) return result;

  result.status = "failed";
  result.reasons.push(failedStepReason("pre-commit", preCommit));
  const reset = yield* runStep({
    cwd: input.worktreeDir,
    name: "reset pre-commit changes",
    command: ["git", "-C", input.worktreeDir, "checkout", "--", "."],
    steps: result.steps,
    runCommand: commandRunner,
  });
  if (!reset) result.reasons.push(spawnedStepError("reset pre-commit changes", result.steps));
  else if (reset.exitCode !== 0) result.reasons.push(failedStepReason("reset pre-commit changes", reset));
  return result;
});

export function runPreCommitGate(input: PreCommitInput): Promise<CiParityResult> {
  return runPromise(runPreCommitGateEffect(input));
}

const changedFileDigests = (worktreeDir: string, names: string[]) => Effect.gen(function* () {
  const digests = new Map<string, string | null>();
  for (const name of names) {
    const digest = yield* fromPromise(() => readFile(resolve(worktreeDir, name))).pipe(
      Effect.map((bytes): string | null => Bun.hash(bytes).toString(16)),
      Effect.orElseSucceed(() => null),
    );
    digests.set(name, digest);
  }
  return digests;
});

function changedNames(result: { stdout: string }): string[] {
  return result.stdout.split(/\r?\n/).map((name) => name.trim()).filter(Boolean);
}

/** Run the same pinned pre-commit hooks as CI parity, preserving any hook edits. */
export const runPreCommitAutofixEffect = (input: PreCommitInput) => Effect.gen(function* () {
  if (!input.runCommand && (yield* remoteBuildsEnabledEffect)) return yield* executeBuildTaskEffect<PreCommitAutofixResult>(input.worktreeDir, { kind: "autofix", input: { ...input } });
  const steps: CiParityStep[] = [];
  const commandRunner = stepRunner(input.runCommand);
  const probe = yield* runStep({ cwd: input.worktreeDir, name: "pre-commit version", command: ["pre-commit", "--version"], steps, runCommand: commandRunner });
  if (!probe || probe.exitCode !== 0) {
    const skipped: PreCommitAutofixResult = { status: "skipped", reformattedFiles: [], warnings: ["pre-commit is unavailable"], steps };
    return skipped;
  }
  const beforeStep = yield* runStep({ cwd: input.worktreeDir, name: "list changed files before pre-commit", command: ["git", "-C", input.worktreeDir, "diff", "--name-only", "HEAD"], steps, runCommand: commandRunner });
  const beforeNames = beforeStep?.exitCode === 0 ? changedNames(beforeStep) : [];
  const beforeDigests = yield* changedFileDigests(input.worktreeDir, beforeNames);
  const preCommit = yield* runStep({
    cwd: input.worktreeDir, name: "pre-commit autofix",
    command: ["pre-commit", "run", "--show-diff-on-failure", "--color=never", "--all-files"],
    steps, runCommand: commandRunner, options: { env: { PRE_COMMIT_HOME: input.cacheDir } },
  });
  const warnings: string[] = [];
  if (!preCommit) warnings.push(spawnedStepError("pre-commit autofix", steps));
  else if (preCommit.exitCode !== 0) warnings.push(failedStepReason("pre-commit autofix", preCommit));
  const afterStep = yield* runStep({ cwd: input.worktreeDir, name: "list changed files after pre-commit", command: ["git", "-C", input.worktreeDir, "diff", "--name-only", "HEAD"], steps, runCommand: commandRunner });
  const afterNames = afterStep?.exitCode === 0 ? changedNames(afterStep) : beforeNames;
  const candidates = [...new Set([...beforeNames, ...afterNames])].sort();
  const afterDigests = yield* changedFileDigests(input.worktreeDir, candidates);
  const finished: PreCommitAutofixResult = {
    status: "finished",
    reformattedFiles: candidates.filter((name) => beforeDigests.get(name) !== afterDigests.get(name)),
    warnings,
    steps,
  };
  return finished;
});

/** Run the same pinned pre-commit hooks as CI parity, preserving any hook edits. */
export function runPreCommitAutofix(input: PreCommitInput): Promise<PreCommitAutofixResult> {
  return runPromise(runPreCommitAutofixEffect(input));
}
