import { randomUUID } from "node:crypto";
import type { SandboxHandle } from "@server/core/job-queue/sandbox.js";
import { SANDBOX_QA_STAMP_PATH } from "@server/core/job-queue/provisioning.js";
import { packageRoot } from "@server/core/knowledge/paths.js";
import { sandboxQaScanPlan } from "@server/core/validation/qa/sandbox-scan.js";
import type { ResolvedRegisteredTool } from "../resolver.js";
import { runWorkspaceToolApiEffect, sandboxPrerequisiteMissing, sandboxProbe, sandboxToolCacheRoot } from "./workspace-tool-exec.js";
import { Effect } from "effect";
import { fromPromise, fromSync, type Rejected, runPromise } from "@server/core/shared/run";

/** A `--text` snippet larger than this travels as a sandbox file (Linux caps one argv string at 128 KiB). */
export const REVIEW_LINT_TEXT_ARG_MAX_BYTES = 96 * 1024;

/** The input of a review_lint scan in the worker sandbox. */
export interface SandboxReviewLintScanParams {
  sandboxHandle: SandboxHandle;
  resolved: ResolvedRegisteredTool;
  resolvedTool: Record<string, unknown>;
  args: string[];
  timeoutScale?: number | undefined;
}

/**
 * review_lint `scan.py` in the worker sandbox: file calls read the claim's
 * sandbox checkout, text calls pass the snippet as an argument (or, when
 * large, as a file written into the sandbox). The standards env is the QA
 * lint's sandbox mapping (`sandboxQaScanPlan`) over the QA assets provisioning
 * synced under SANDBOX_QA_ROOT; without their stamp the tool answers
 * `sandbox_prerequisite_missing` and never runs on the host.
 */
export const runSandboxReviewLintScanEffect = (params: SandboxReviewLintScanParams): Effect.Effect<Record<string, unknown>, Rejected> => Effect.gen(function* () {
  const { sandboxHandle, resolved, resolvedTool } = params;
  const stamp = yield* fromPromise(() => sandboxProbe(sandboxHandle, ["test", "-f", SANDBOX_QA_STAMP_PATH]));
  if (stamp.exitCode !== 0) return sandboxPrerequisiteMissing(resolved.toolId, `QA assets (${SANDBOX_QA_STAMP_PATH})`, resolvedTool);

  const args = [...params.args];
  const textIndex = args.indexOf("--text");
  if (textIndex >= 0 && Buffer.byteLength(args[textIndex + 1] ?? "", "utf8") > REVIEW_LINT_TEXT_ARG_MAX_BYTES) {
    const path = `${sandboxToolCacheRoot(resolved.toolId)}/scan-input-${randomUUID()}.c`;
    yield* fromPromise(() => sandboxHandle.exec(["mkdir", "-p", sandboxToolCacheRoot(resolved.toolId)], { timeoutMs: 30_000 }));
    const text = args[textIndex + 1] ?? "";
    yield* fromPromise(() => sandboxHandle.writeFile(path, text));
    args.splice(textIndex, 2, "--file", path);
  }
  // sandboxQaScanPlan (core/validation) and packageRoot (core/knowledge) are not ported yet.
  const { env } = yield* fromSync(() => sandboxQaScanPlan({
    resolved,
    orchestratorRoot: packageRoot(),
    repoRoot: resolved.gameRepoRoot,
    hostRepoRoot: resolved.gameHostRepoRoot,
  }));
  return yield* runWorkspaceToolApiEffect({
    sandboxHandle,
    resolved,
    resolvedTool,
    scriptName: "scan.py",
    args,
    timeoutScale: params.timeoutScale,
    env,
  });
});

export function runSandboxReviewLintScan(params: SandboxReviewLintScanParams): Promise<Record<string, unknown>> {
  return runPromise(runSandboxReviewLintScanEffect(params));
}
