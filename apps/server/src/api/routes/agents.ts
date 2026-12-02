import type { KernelPreviewOptions } from "@server/core/agent-catalog/kernel-preview.js";
import {
  COMPILER_DELTA_PREVIEW_VARIANTS,
  isCompilerDeltaPreviewVariant,
} from "@server/core/agent-catalog/kernel-preview.js";
import {
  isPreviousAttemptVariant,
  PREVIOUS_ATTEMPT_VARIANTS,
} from "@server/core/agent-catalog/agents/running/worker/previous-attempt.js";
import { parseAdvisoryAdjudicationMode } from "@server/core/game-registry/runtime-options.js";
import { fromSync, runPromise, type Rejected } from "@server/core/shared/run";
import { Effect, Result } from "effect";

type JsonResponder = (data: unknown, init?: ResponseInit) => Response;

export interface AgentsApiRouteDeps {
  json: JsonResponder;
  loadKernelAgentsPayload: (paths: unknown, options?: KernelPreviewOptions) => unknown;
  requestPaths: (url: URL, options: { useDefaultGame?: boolean }) => unknown;
}

export function handleAgentsApiRoute(url: URL, deps: AgentsApiRouteDeps): Promise<Response | null> {
  return runPromise(handleAgentsApiRouteEffect(url, deps));
}

export const handleAgentsApiRouteEffect = (url: URL, deps: AgentsApiRouteDeps): Effect.Effect<Response | null, Rejected> => Effect.gen(function* () {
  if (url.pathname !== "/api/kernel/agents") return null;
  const rawTarget = url.searchParams.get("target")?.trim();
  let options: KernelPreviewOptions | undefined;
  if (rawTarget) {
    const separator = rawTarget.lastIndexOf(":");
    const unit = rawTarget.slice(0, separator).trim();
    const symbol = rawTarget.slice(separator + 1).trim();
    if (separator < 1 || !unit || !symbol) {
      return yield* fromSync(() => deps.json({ error: "target must use <unit>:<symbol>" }, { status: 400 }));
    }
    options = { target: { unit, symbol } };
  }
  const rawMode = url.searchParams.get("advisory_adjudication");
  if (rawMode !== null) {
    const mode = yield* fromSync(() => parseAdvisoryAdjudicationMode(rawMode, "advisory_adjudication")).pipe(Effect.result);
    if (Result.isFailure(mode)) {
      const error = mode.failure.cause;
      return yield* fromSync(() => deps.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 }));
    }
    options = { ...options, advisoryAdjudication: mode.success };
  }
  // Which `previous_attempt` variant the worker sample renders (active steering gate only).
  const rawPreviousAttempt = url.searchParams.get("previous_attempt");
  if (rawPreviousAttempt !== null) {
    if (!isPreviousAttemptVariant(rawPreviousAttempt)) {
      return yield* fromSync(() => deps.json({ error: `previous_attempt must be one of: ${PREVIOUS_ATTEMPT_VARIANTS.join(", ")}` }, { status: 400 }));
    }
    options = { ...options, previousAttempt: rawPreviousAttempt };
  }
  // Which `compiler_delta` variant the worker sample's steering_probe renders (enforced steering gate only).
  const rawCompilerDelta = url.searchParams.get("compiler_delta");
  if (rawCompilerDelta !== null) {
    if (!isCompilerDeltaPreviewVariant(rawCompilerDelta)) {
      return yield* fromSync(() => deps.json({ error: `compiler_delta must be one of: ${COMPILER_DELTA_PREVIEW_VARIANTS.join(", ")}` }, { status: 400 }));
    }
    options = { ...options, compilerDelta: rawCompilerDelta };
  }
  const paths = yield* fromSync(() => deps.requestPaths(url, { useDefaultGame: true }));
  const previewOptions = options;
  return yield* fromSync(() => deps.json(deps.loadKernelAgentsPayload(paths, previewOptions)));
});
