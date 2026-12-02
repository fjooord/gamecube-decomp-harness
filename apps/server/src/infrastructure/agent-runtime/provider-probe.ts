import { ModelRuntime } from "@codecaine-ai/agent-kernel/pi-sdk";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadLocalEnv } from "@server/infrastructure/env";
import { Config, Data, Effect, Option, Schema } from "effect"
import { fromPromise, fromSync, runPromise, tryCatch } from "@server/core/shared/run";

export const ProviderProbeResult = Schema.Struct({
  success: Schema.mutableKey(Schema.Boolean),
  error: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type ProviderProbeResult = typeof ProviderProbeResult.Type

/** The probe's model is not in the Pi model registry. */
export class ProviderProbeError extends Data.TaggedError("ProviderProbeError")<{
  readonly message: string;
}> {}

type ProbeOptions = { provider: string; model: string; timeoutMs?: number; signal?: AbortSignal };
type ProbeDeps = { createRuntime?: typeof ModelRuntime.create };

const piAgentDir = Config.option(Config.String("PI_CODING_AGENT_DIR")).pipe(
  Config.map((option) => {
    const configured = Option.getOrUndefined(option);
    return configured === "~" ? homedir()
      : configured?.startsWith("~/") ? join(homedir(), configured.slice(2))
      : configured || join(homedir(), ".pi", "agent");
  }),
);

const probeWorkerProviderEffect = Effect.fn("probeWorkerProvider")(function* (options: ProbeOptions, deps: ProbeDeps) {
  yield* fromSync(() => loadLocalEnv());
  const agentDir = yield* piAgentDir;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const request = Effect.gen(function* () {
    const runtime = yield* fromPromise(() => (deps.createRuntime ?? ModelRuntime.create)({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      allowModelNetwork: false,
    }));
    const model = yield* fromSync(() => runtime.getModel(options.provider, options.model));
    if (!model) {
      return yield* new ProviderProbeError({ message: `Pi model not found: ${options.provider}/${options.model}` });
    }
    const response = yield* fromPromise(() => runtime.completeSimple(model, {
      messages: [{ role: "user", content: "Reply OK.", timestamp: Date.now() }],
    }, { maxTokens: 16, maxRetries: 0, timeoutMs, signal }));
    const result: ProviderProbeResult = response.stopReason === "error" || response.stopReason === "aborted"
      ? { success: false, error: response.errorMessage ?? `Provider probe ${response.stopReason}` }
      : { success: true };
    return result;
  });
  return yield* tryCatch(
    request.pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.sync((): ProviderProbeResult => {
            controller.abort();
            return { success: false, error: `Provider probe timed out after ${timeoutMs}ms` };
          }),
      }),
    ),
    (error) =>
      Effect.succeed<ProviderProbeResult>({ success: false, error: error instanceof Error ? error.message : String(error) }),
  );
});

/** One tool-free request using the same Pi auth/model configuration as workers. */
export function probeWorkerProvider(options: ProbeOptions, deps: ProbeDeps = {}): Promise<ProviderProbeResult> {
  return runPromise(probeWorkerProviderEffect(options, deps));
}
