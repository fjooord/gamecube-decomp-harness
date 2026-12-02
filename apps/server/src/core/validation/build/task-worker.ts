// Bundled for Daytona. No database or lifecycle authority is sent to this worker.
import { readFile, readdir, stat, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Config, Console, Data, Duration, Effect, Exit, Option } from "effect";
import { fromPromise, fromSync, reason, type Rejected, runPromise } from "@server/core/shared/run";
import { applyProcessEnvPatch } from "@server/infrastructure/agent-runtime/runtime/process-env";
import { forceReportRunEffect } from "../report/run.js";
import { runCiParityGateEffect, runPreCommitGateEffect, runPreCommitAutofixEffect } from "../ci-parity/run.js";
import { buildObjectForSourceEffect, captureUnitMatchSnapshotEffect } from "../qa/repair-checks.js";
import { runQaScanDiffEffect } from "../qa/scan-diff.js";
import { runClangFormatApplyEffect, runClangFormatCheckEffect } from "../format/clang-format.js";
import { SYMBOL_BASELINE_DIR, runSymbolCheckEffect, snapshotBaselineObjectsEffect, symbolCheckSourcePaths } from "../symbols/symbol-check.js";
import { runCommand, runCommandEffect, type RunCommandOptions } from "@server/infrastructure/shell/run-command.js";
import { baseConfigureCommand, configureCommandWithWrapper } from "@server/core/game-registry/configure-command.js";
import type { BuildTask } from "./execution.js";
import { evaluateSandboxProbe, STEERING_CLANG_PROBE_PY, STEERING_NO_CLANG_REASON } from "../steering/clang-probe.js";
import { applyCompileSummary, verifyApplyCompilesEffect, type SteeringApplyVerify } from "../steering/apply-verify.js";

/** The sandbox configure or toolchain step failed; `buildFixerDiagnostics` carries its output. */
class TaskWorkerError extends Data.TaggedError("TaskWorkerError")<{ readonly message: string; readonly buildFixerDiagnostics?: string }> {}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The image bakes its build with `worker-image.json` `configure_args` (tool
 * paths, version, map). Reconfiguring with the same line keeps the sandbox on
 * the baked toolchain instead of letting configure.py's default pins download
 * a different objdiff/binutils, which would change report scores.
 */
const imageConfigureCommand = Effect.gen(function* () {
  const toolsDir = Option.getOrElse(yield* Config.option(Config.String("ORCH_IMAGE_TOOLS_DIR")), () => "/opt/image-tools");
  const path = resolve(toolsDir, "worker-image.json");
  return yield* fromPromise(() => readFile(path, "utf8")).pipe(
    Effect.flatMap((text) => fromSync(() => JSON.parse(text) as { configure_args?: unknown })),
    Effect.map((config): string | null => {
      const args = config.configure_args;
      if (!Array.isArray(args) || args.length === 0 || !args.every((arg): arg is string => typeof arg === "string")) return null;
      return `python3 configure.py ${args.map(shellQuote).join(" ")}`;
    }),
    Effect.orElseSucceed(() => null),
  );
});

/** The request the host writes (daytona.ts). It names paths inside this sandbox only. */
interface Request { repoRoot: string; sourceTree: string; task: BuildTask; reportOptions: { reportPath: string; reportChangesPath: string }; gameKind: string; logDir: string; resultPath: string; artifactRoots: string[]; extraArtifacts: string[] }

const runTask = (request: Request) => Effect.gen(function* () {
  const input = request.task.input;
  const run = (command: string[], options: RunCommandOptions = {}) => runCommandEffect(request.repoRoot, command, options);
  // Configure on Linux even if a baked build.ninja exists. Host binaries and
  // platform-specific build files are never uploaded.
  if (input.skipConfigure !== true && !["precommit", "autofix", "report-changes", "format-check", "format-apply"].includes(request.task.kind)) {
    const configureCommand = typeof input.configureCommand === "string"
      ? input.configureCommand
      : configureCommandWithWrapper((yield* imageConfigureCommand) ?? baseConfigureCommand({ kind: request.gameKind }), "build/tools/wibo");
    const configured = yield* run(["/bin/sh", "-c", configureCommand], { timeoutMs: 600_000 });
    yield* fromPromise(() => writeFile(resolve(request.logDir, "configure.stdout.log"), configured.stdout));
    yield* fromPromise(() => writeFile(resolve(request.logDir, "configure.stderr.log"), configured.stderr));
    if (configured.exitCode !== 0) {
      return yield* new TaskWorkerError({
        message: `Sandbox configure failed (${configured.exitCode}): ${configured.stderr || configured.stdout}`,
        buildFixerDiagnostics: configured.stderr || configured.stdout,
      });
    }
    // MWCC timestamps outputs to whole seconds. Download/extraction changes the
    // compiler directory at nanosecond precision, so compiling in that same
    // second leaves PCH output older than its input even after success.
    const toolchain = yield* run(["ninja", "build/compilers"], { timeoutMs: 600_000 });
    yield* fromPromise(() => writeFile(resolve(request.logDir, "toolchain.log"), toolchain.stdout + "\n" + toolchain.stderr));
    if (toolchain.exitCode !== 0) return yield* new TaskWorkerError({ message: `Sandbox toolchain preparation failed: ${toolchain.stderr || toolchain.stdout}` });
    yield* Effect.sleep(Duration.millis(1100));
  }
  switch (request.task.kind) {
    case "report": return yield* forceReportRunEffect(request.repoRoot, { ...input, kind: request.gameKind, logDir: request.logDir, toolPlatform: "linux-x86_64" });
    case "ci": return yield* runCiParityGateEffect(input as unknown as Parameters<typeof runCiParityGateEffect>[0]);
    case "precommit": return yield* runPreCommitGateEffect(input as unknown as Parameters<typeof runPreCommitGateEffect>[0]);
    case "autofix": return yield* runPreCommitAutofixEffect(input as unknown as Parameters<typeof runPreCommitAutofixEffect>[0]);
    case "object": return yield* buildObjectForSourceEffect(input as unknown as Parameters<typeof buildObjectForSourceEffect>[0]);
    case "unit-snapshot": return yield* captureUnitMatchSnapshotEffect(input as unknown as Parameters<typeof captureUnitMatchSnapshotEffect>[0]);
    case "qa": {
      // Map/order QA invokes Ninja freshness and object inspection. Keep its
      // prerequisites in the same sandbox as the scan.
      yield* forceReportRunEffect(request.repoRoot, { ...request.reportOptions, kind: request.gameKind, generateChanges: false, logDir: request.logDir });
      const value = yield* runQaScanDiffEffect(input as unknown as Parameters<typeof runQaScanDiffEffect>[0]);
      if ((value as { exitCode: number }).exitCode !== 0) {
        const check = yield* run(["ninja", "-n", "-d", "explain", request.reportOptions.reportPath]);
        yield* fromPromise(() => writeFile(resolve(request.logDir, "qa-freshness.log"), check.stdout + "\n" + check.stderr));
      }
      return value;
    }
    case "report-changes": return yield* run(["build/tools/objdiff-cli", "report", "changes", "-o", input.changesPath as string, input.baselinePath as string, input.reportPath as string]);
    case "command": return yield* run(input.command as string[], (input.options ?? {}) as RunCommandOptions);
    // The steering gate's IR oracle must be LLVM 21: probe first and never run steering_check.py on another clang.
    case "steering": {
      const options = input.options as RunCommandOptions | undefined;
      const probe = evaluateSandboxProbe(yield* run(["python3", "-c", STEERING_CLANG_PROBE_PY], { env: options?.env, timeoutMs: 60_000 }));
      if (!probe.ok) {
        return { exitCode: 125, stdout: "", stderr: `steering build sandbox refused: ${STEERING_NO_CLANG_REASON} (${probe.reason})`, probe };
      }
      const result = yield* run(input.command as string[], options ?? {});
      const verify = input.verify as SteeringApplyVerify | undefined;
      if (result.exitCode !== 0 || !verify) return { ...result, probe };
      // apply: every unit whose source or included header changed must still compile, or no patch leaves the sandbox.
      const compile = yield* verifyApplyCompilesEffect((command, commandOptions) => runCommand(request.repoRoot, command, commandOptions), request.sourceTree, verify, options?.timeoutMs);
      if (compile.ok) return { ...result, probe, compile };
      // Back to the verified input tree, untracked apply output included: the patch below comes out empty.
      const reset = yield* run(["git", "read-tree", "--reset", "-u", request.sourceTree]);
      return { exitCode: 4, stdout: result.stdout, stderr: `${applyCompileSummary(compile)}${reset.exitCode !== 0 ? `; tree reset failed: ${reset.stderr}` : ""}`, probe, compile };
    }
    // The image bakes the game's pinned clang-format; both kinds report its version so callers can assert the pin.
    case "format-check": return yield* runClangFormatCheckEffect({ files: input.paths as string[], exec: (command, options) => runCommand(request.repoRoot, command, options) });
    case "format-apply": return yield* runClangFormatApplyEffect({ files: input.paths as string[], exec: (command, options) => runCommand(request.repoRoot, command, options) });
    case "symbol-check": {
      const exec = (command: string[], options?: RunCommandOptions) => runCommand(request.repoRoot, command, options);
      const files = symbolCheckSourcePaths(input.paths as string[]);
      const baselineRevision = typeof input.baselineRevision === "string" ? input.baselineRevision : null;
      // The image's warm objects are exactly the baseline when the baseline is
      // the baked revision; snapshot them before HEAD's build overwrites them.
      // Otherwise the check builds the baseline in a detached worktree, as CI does.
      const baked = yield* run(["git", "rev-parse", "--verify", "refs/heads/baked^{commit}"]);
      let baselineDir: string | null = null;
      if (baselineRevision && baked.exitCode === 0 && baked.stdout.trim() === baselineRevision) {
        const snapshot = yield* snapshotBaselineObjectsEffect({ exec, files, dir: SYMBOL_BASELINE_DIR });
        yield* fromPromise(() => writeFile(resolve(request.logDir, "symbol-baseline-snapshot.log"), snapshot.stdout + "\n" + snapshot.stderr));
        if (snapshot.exitCode === 0) baselineDir = SYMBOL_BASELINE_DIR;
      }
      const value = yield* runSymbolCheckEffect({
        files, config: { script: input.script as string, map: input.map as string }, baseline: { dir: baselineDir, revision: baselineRevision },
        repoRoot: request.repoRoot, version: typeof input.version === "string" ? input.version : "GMSJ01", exec,
        timeoutMs: typeof input.timeoutMs === "number" ? input.timeoutMs : undefined,
      });
      yield* fromPromise(() => writeFile(resolve(request.logDir, "symbol-check.log"), value.output ?? ""));
      return value;
    }
  }
  return undefined;
});

const collect = (artifacts: string[], root: string, logs = false): Effect.Effect<void, Rejected> => Effect.gen(function* () {
  const entries = yield* fromPromise(() => readdir(root, { withFileTypes: true })).pipe(Effect.orElseSucceed(() => []));
  for (const entry of entries) {
    const path = resolve(root, entry.name);
    if (entry.isDirectory() && !["tools", "compilers", ".git"].includes(entry.name)) yield* collect(artifacts, path, logs);
    else if (entry.isFile() && (logs || /^(?:report(?:_changes)?|baseline)\.json$/.test(entry.name))) artifacts.push(path);
  }
});

const main = Effect.gen(function* () {
  const requestPath = process.argv[2] ?? "";
  const requestText = yield* fromPromise(() => readFile(requestPath, "utf8"));
  const request: Request = yield* fromSync(() => JSON.parse(requestText));
  yield* fromPromise(() => mkdir(request.logDir, { recursive: true }));
  const input = request.task.input;
  const outcome = yield* Effect.exit(runTask(request));
  let value: unknown;
  let failure: Record<string, unknown> | undefined;
  if (Exit.isSuccess(outcome)) {
    value = outcome.value;
  } else {
    const e = reason(outcome.cause) as Error & Record<string, unknown>;
    failure = { message: e.message, stack: e.stack, buildFixerDiagnostics: e.buildFixerDiagnostics, logPaths: e.logPaths };
  }
  const artifacts: string[] = [];
  if (input.skipConfigure !== true && ["report", "command", "ci"].includes(request.task.kind)) {
    for (const root of request.artifactRoots) yield* collect(artifacts, root);
  }
  yield* collect(artifacts, request.logDir, true);
  const metadata = input.skipConfigure !== true && ["report", "command"].includes(request.task.kind) ? ["build.ninja", "objdiff.json", "compile_commands.json"] : [];
  for (const name of [...metadata, ...request.extraArtifacts]) {
    const path = resolve(request.repoRoot, name);
    if (yield* fromPromise(() => stat(path)).pipe(Effect.as(true), Effect.orElseSucceed(() => false))) artifacts.push(path);
  }
  // Compare the full resulting tree to the verified input, including hook-staged
  // edits and newly created source files. Build caches stay ignored.
  yield* runCommandEffect(request.repoRoot, ["git", "add", "-A"]);
  const changed = yield* runCommandEffect(request.repoRoot, ["git", "diff", "--binary", "--no-ext-diff", request.sourceTree, "--"]);
  yield* fromPromise(() => writeFile(request.resultPath, JSON.stringify({ value, failure, artifacts: [...new Set(artifacts)], sourcePatch: changed.stdout })));
  // The host reads this one stdout line as the worker's summary.
  yield* Console.log(JSON.stringify({ task: request.task.kind, success: !failure, artifacts: artifacts.length }));
});

// This process is the build sandbox: every build in it runs here, never in another sandbox,
// and a report is always rebuilt (no reuse key travels with the source). Set before the
// first facade run, whose ConfigProvider reads the environment once.
applyProcessEnvPatch({ ORCH_BUILD_EXECUTION: "local", ORCH_REPORT_REUSE: undefined });
await runPromise(main);
