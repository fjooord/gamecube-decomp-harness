import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBashToolDefinition,
  type BashOperations,
} from "@codecaine-ai/agent-kernel/pi-sdk";
import type { PiPromptBundle, PiRunResult, RuntimeAgentRole } from "@server/core/shared/types";
import { loadLocalEnv } from "@server/infrastructure/env";
import { buildAgentTools, type AgentToolProfileInput, type AgentToolRuntimeContext } from "@server/core/tools/index.js";
import { applyProcessEnvPatch } from "./process-env.js";
import { Data, Effect, Schema } from "effect"
import { fromPromise, fromSync, runPromise, tryCatch } from "@server/core/shared/run";

/** The Pi SDK has no model or session manager for a run. */
export class PiAgentError extends Data.TaggedError("PiAgentError")<{
  readonly message: string;
}> {}

export interface PiRunOptions {
  role: RuntimeAgentRole;
  /** Catalog agent id when it differs from the runtime role. */
  catalogAgentId?: string;
  /** Existing host cwd used by Pi and Agent Kernel session/resource machinery. */
  cwd: string;
  /** Legacy host override for direct Pi callers whose cwd is still agent-visible. */
  hostCwd?: string;
  prompt: PiPromptBundle;
  outputDir: string;
  dryRun: boolean;
  provider?: string;
  model?: string;
  thinkingLevel?: string;
  timeoutMs?: number;
  sessionDir?: string;
  env?: Record<string, string | undefined>;
  toolProfile?: AgentToolProfileInput;
  /** Agent/tool-visible context. Remote claims override cwd/repoRoot with the sandbox workspace. */
  toolContext?: Partial<Omit<AgentToolRuntimeContext, "role">>;
  /** Pi built-in tool names to disable for this session (e.g. ["write"]). */
  excludeBuiltinTools?: string[];
  /** Same-named custom definitions replace excluded builtins for remote execution. */
  customTools?: Array<{ name: string }>;
  /** Injectable bash operations used to replace Pi's built-in bash implementation. */
  bashOperations?: BashOperations;
  /** Explicit environment exposed to remote bash; omitting it preserves local Pi behavior. */
  bashEnvironment?: Record<string, string>;
  /** Custom JSONL entries to append immediately after the Pi session is created. */
  customSessionEntries?: PiCustomSessionEntry[];
  /** Custom type used for Pi lifecycle JSONL entries; omitted disables lifecycle markers. */
  piLifecycleCustomType?: string;
}

export const PiCustomSessionEntry = Schema.Struct({
  customType: Schema.mutableKey(Schema.String),
  data: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))
})
export type PiCustomSessionEntry = typeof PiCustomSessionEntry.Type

export const PiToolRegistration = Schema.Struct({
  customTools: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ name: Schema.mutableKey(Schema.String) })))),
  excludedTools: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))
})
export type PiToolRegistration = typeof PiToolRegistration.Type

export const DEFAULT_PI_PROVIDER = "codex-lb";
export const DEFAULT_PI_MODEL = "gpt-5.6-sol";
export const DEFAULT_PI_THINKING_LEVEL = "medium";
export const DEFAULT_PI_SESSION_DIR_NAME = ".pi-sessions";

function packageRoot(): string {
  return fileURLToPath(new URL("../../../../../..", import.meta.url));
}

export function defaultPiSessionRoot(): string {
  return resolve(packageRoot(), DEFAULT_PI_SESSION_DIR_NAME);
}

export function defaultPiSessionDir(role: RuntimeAgentRole): string {
  return resolve(defaultPiSessionRoot(), role);
}

const writeOutput = (path: string, text: string) =>
  fromPromise(() => mkdir(dirname(path), { recursive: true })).pipe(
    Effect.andThen(fromPromise(() => writeFile(path, text))),
  );

// The provider expects "xhigh"; "x-high"/"x_high" variants make it error and fall
// back to a different model, so normalize here where every agent's config flows through.
function normalizeThinkingLevel(level: string): string {
  const normalized = level.trim().toLowerCase();
  return normalized === "x-high" || normalized === "x_high" ? "xhigh" : normalized;
}

function piConfig(options: PiRunOptions): { provider: string; model: string; thinkingLevel: string } {
  return {
    provider: options.provider ?? DEFAULT_PI_PROVIDER,
    model: options.model ?? DEFAULT_PI_MODEL,
    thinkingLevel: normalizeThinkingLevel(options.thinkingLevel ?? DEFAULT_PI_THINKING_LEVEL),
  };
}

function dryRunTranscript(
  options: PiRunOptions,
  paths: { systemPromptPath: string; userPromptPath: string },
  customTools: Array<{ name: string }>,
): string {
  const config = piConfig(options);
  return [
    `[dry-run ${options.role} Pi agent]`,
    `cwd: ${options.cwd}`,
    `provider: ${config.provider}`,
    `model: ${config.model}`,
    `thinking: ${config.thinkingLevel}`,
    `session_dir: ${options.sessionDir ?? defaultPiSessionDir(options.role)}`,
    `env_overrides: ${Object.keys(options.env ?? {}).sort().join(", ") || "(none)"}`,
    `system_template: ${options.prompt.systemTemplatePath}`,
    `user_template: ${options.prompt.userTemplatePath}`,
    `system_prompt_artifact: ${paths.systemPromptPath}`,
    `user_prompt_artifact: ${paths.userPromptPath}`,
    `custom_tools: ${customTools.map((tool) => tool.name).join(", ") || "(none)"}`,
    `custom_session_entries: ${options.customSessionEntries?.map((entry) => entry.customType).join(", ") || "(none)"}`,
    `pi_lifecycle_custom_type: ${options.piLifecycleCustomType ?? "(none)"}`,
    "",
    "=== SYSTEM PROMPT ===",
    options.prompt.systemPrompt,
    "",
    "=== INITIAL USER PROMPT ===",
    options.prompt.userPrompt,
  ].join("\n");
}

function textFromContentPart(part: unknown): string {
  if (typeof part === "string") return part;
  if (!part || typeof part !== "object") return "";
  const record = part as Record<string, unknown>;
  if (record.type === "text" && typeof record.text === "string") return record.text;
  if (record.type === "output_text" && typeof record.text === "string") return record.text;
  return "";
}

export function buildPiToolRegistration(
  options: Pick<
    PiRunOptions,
    "cwd" | "toolContext" | "customTools" | "bashOperations" | "bashEnvironment" | "excludeBuiltinTools"
  >,
  baseCustomTools: Array<{ name: string }>,
): PiToolRegistration {
  const toolCwd = options.toolContext?.cwd ?? options.cwd;
  const customTools: Array<{ name: string }> = [
    ...baseCustomTools,
    ...(options.customTools ?? []),
    ...(options.bashOperations
      ? [createBashToolDefinition(toolCwd, {
          operations: options.bashOperations,
          ...(options.bashEnvironment
            ? {
                exposeSessionEnvironment: false,
                spawnHook: (context) => ({ ...context, env: { ...options.bashEnvironment } }),
              }
            : {}),
        })]
      : []),
  ];
  const customToolNames = new Set(customTools.map((tool) => tool.name));
  return {
    customTools,
    // Pi applies excludeTools after custom registration, so excluding a same-named
    // replacement would remove both the builtin and its sandbox replacement.
    excludedTools: (options.excludeBuiltinTools ?? []).filter(
      (name) => !customToolNames.has(name),
    ),
  };
}

function textFromMessage(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const record = message as Record<string, unknown>;
  if (record.role && record.role !== "assistant") return "";
  const content = record.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(textFromContentPart).join("");
  return "";
}

type SessionManagerWithCustomEntries = {
  appendCustomEntry?: (customType: string, data?: unknown) => string;
};

function appendCustomEntry(
  sessionManager: SessionManagerWithCustomEntries | undefined,
  customType: string,
  data?: unknown,
): void {
  if (typeof sessionManager?.appendCustomEntry !== "function") {
    console.warn(`Pi SessionManager cannot append custom entry ${customType}`);
    return;
  }
  sessionManager.appendCustomEntry(customType, data);
}

function attachPiLifecycleLogger(session: any, customType: string): (() => void) | undefined {
  const sessionManager = session?.sessionManager as SessionManagerWithCustomEntries | undefined;
  if (typeof session?.subscribe !== "function") return undefined;
  let turnIndex = 0;
  return session.subscribe((event: any) => {
    switch (event?.type) {
      case "agent_start":
        turnIndex = 0;
        appendCustomEntry(sessionManager, customType, { phase: "agent_start" });
        break;
      case "agent_end": {
        const messages = Array.isArray(event.messages) ? event.messages : [];
        const last = messages.at(-1) as { usage?: { input?: number; output?: number } } | undefined;
        appendCustomEntry(sessionManager, customType, {
          phase: "agent_end",
          inputTokens: last?.usage?.input,
          outputTokens: last?.usage?.output,
        });
        break;
      }
      case "turn_start":
        appendCustomEntry(sessionManager, customType, {
          phase: "turn_start",
          turnIndex,
        });
        break;
      case "turn_end":
        appendCustomEntry(sessionManager, customType, {
          phase: "turn_end",
          turnIndex,
          stopReason: event.message?.stopReason,
        });
        turnIndex += 1;
        break;
      default:
        break;
    }
  });
}

/** Fail with `message` when `effect` runs longer than `timeoutMs`. No limit when it is unset or not positive. */
function withTimeout<A, E>(
  effect: Effect.Effect<A, E>,
  timeoutMs: number | undefined,
  message: string,
): Effect.Effect<A, E | PiAgentError> {
  if (!timeoutMs || timeoutMs <= 0) return effect;
  return effect.pipe(
    Effect.timeoutOrElse({ duration: timeoutMs, orElse: () => Effect.fail(new PiAgentError({ message })) }),
  );
}

const runPiAgentEffect = Effect.fn("runPiAgent")(function* (options: PiRunOptions) {
  yield* fromSync(() => loadLocalEnv());
  const sessionId = randomUUID();
  const outputPath = resolve(options.outputDir, `${options.role}_${sessionId}.txt`);
  const systemPromptPath = resolve(options.outputDir, `${options.role}_${sessionId}.system.md`);
  const userPromptPath = resolve(options.outputDir, `${options.role}_${sessionId}.user.md`);
  const toolContext: AgentToolRuntimeContext = {
    role: options.role,
    cwd: options.cwd,
    repoRoot: options.cwd,
    ...options.toolContext,
  };
  const toolRegistration = buildPiToolRegistration(
    options,
    yield* fromSync(() => buildAgentTools(toolContext, options.toolProfile)),
  );
  const { customTools } = toolRegistration;
  yield* writeOutput(systemPromptPath, options.prompt.systemPrompt);
  yield* writeOutput(userPromptPath, options.prompt.userPrompt);

  if (options.dryRun) {
    const rawText = dryRunTranscript(options, { systemPromptPath, userPromptPath }, customTools);
    yield* writeOutput(outputPath, rawText);
    const dryRunResult: PiRunResult = {
      sessionId,
      sessionDir: options.sessionDir ?? defaultPiSessionDir(options.role),
      outputPath,
      systemPromptPath,
      userPromptPath,
      rawText,
      dryRun: true,
    };
    return dryRunResult;
  }

  const pi = (yield* fromPromise(() => import("@codecaine-ai/agent-kernel/pi-sdk"))) as Record<string, any>;
  const config = piConfig(options);
  const sessionDir = options.sessionDir ?? defaultPiSessionDir(options.role);
  yield* fromPromise(() => mkdir(sessionDir, { recursive: true }));
  const { authStorage, modelRegistry, model } = yield* fromSync(() => {
    const authStorage = pi.AuthStorage?.create?.();
    const modelRegistry = pi.ModelRegistry?.create?.(authStorage);
    return { authStorage, modelRegistry, model: modelRegistry?.find?.(config.provider, config.model) };
  });
  if (!model) {
    return yield* new PiAgentError({ message: `Pi model not found: ${config.provider}/${config.model}` });
  }
  const hostCwd = options.hostCwd ?? options.cwd;
  const sessionManager = yield* fromSync(() => pi.SessionManager?.create?.(hostCwd, sessionDir));
  if (!sessionManager) {
    return yield* new PiAgentError({ message: "Pi SessionManager.create is unavailable; cannot persist session files" });
  }
  let resourceLoader: any;
  if (typeof pi.DefaultResourceLoader === "function") {
    resourceLoader = yield* fromSync(() => new pi.DefaultResourceLoader({
      cwd: hostCwd,
      agentDir: typeof pi.getAgentDir === "function" ? pi.getAgentDir() : hostCwd,
      systemPromptOverride: () => options.prompt.systemPrompt,
      appendSystemPromptOverride: () => [],
    }));
    yield* fromPromise(() => resourceLoader.reload?.());
  }
  let rawText = "";
  let finalAssistantText = "";
  let session: any;
  let unsubscribe: (() => void) | undefined;
  let unsubscribeLifecycle: (() => void) | undefined;

  const runSession = Effect.gen(function* () {
    yield* fromSync(() => process.chdir(hostCwd));
    const created = yield* fromPromise(() => pi.createAgentSession({
      cwd: hostCwd,
      authStorage,
      model,
      modelRegistry,
      thinkingLevel: config.thinkingLevel,
      sessionManager,
      // Pi 1.0 warms the prompt cache by default with extra requests; off, as in the kernel.
      settingsManager: pi.SettingsManager.inMemory({ cacheWarming: "off" }),
      resourceLoader,
      customTools,
      ...(toolRegistration.excludedTools.length
        ? { excludeTools: toolRegistration.excludedTools }
        : {}),
    }));
    session = created.session;
    for (const entry of options.customSessionEntries ?? []) {
      appendCustomEntry(session.sessionManager, entry.customType, entry.data);
    }
    if (options.piLifecycleCustomType) {
      unsubscribeLifecycle = attachPiLifecycleLogger(session, options.piLifecycleCustomType);
    }

    let lastAssistantStopReason: string | undefined;
    let lastAssistantErrorMessage: string | undefined;
    unsubscribe = session.subscribe((event: any) => {
      if (event?.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
        rawText += event.assistantMessageEvent.delta;
      }
      if (event?.type === "message_end" || event?.type === "turn_end") {
        const text = textFromMessage(event.message);
        if (text) finalAssistantText = text;
        const record = event.message as Record<string, unknown> | undefined;
        if (record?.role === "assistant") {
          lastAssistantStopReason = typeof record.stopReason === "string" ? record.stopReason : undefined;
          lastAssistantErrorMessage = typeof record.errorMessage === "string" ? record.errorMessage : undefined;
        }
      }
    });
    yield* withTimeout(
      fromPromise(() => session.prompt(options.prompt.userPrompt)),
      options.timeoutMs,
      `${options.role} Pi session timed out after ${Math.round((options.timeoutMs ?? 0) / 1000)}s`,
    );
    const outputText = finalAssistantText || rawText;
    yield* writeOutput(outputPath, outputText);
    const providerError =
      lastAssistantStopReason === "error" ? lastAssistantErrorMessage ?? "provider ended the session with an error and no message" : undefined;
    const completed: PiRunResult = {
      sessionId: String(session.sessionId ?? sessionId),
      ...(typeof session.sessionFile === "string" ? { sessionFile: session.sessionFile } : {}),
      sessionDir,
      outputPath,
      systemPromptPath,
      userPromptPath,
      rawText: outputText,
      dryRun: false,
      ...(providerError === undefined ? {} : { providerError }),
    };
    return completed;
  });

  const failedSession = (error: unknown) =>
    Effect.gen(function* () {
      const message = error instanceof Error ? error.message : String(error);
      const outputText = finalAssistantText || rawText;
      const failureText = outputText ? `${outputText}\n\n[Pi session failed]\n${message}\n` : `[Pi session failed]\n${message}\n`;
      yield* writeOutput(outputPath, failureText);
      const failed: PiRunResult = {
        sessionId: String(session?.sessionId ?? sessionId),
        ...(typeof session?.sessionFile === "string" ? { sessionFile: session.sessionFile } : {}),
        sessionDir,
        outputPath,
        systemPromptPath,
        userPromptPath,
        rawText: failureText,
        dryRun: false,
        failed: true,
        error: message,
      };
      return failed;
    });

  // The session runs in the host cwd with the env overrides; both are restored after it.
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => ({ previousCwd: process.cwd(), restoreEnv: applyProcessEnvPatch(options.env) })),
    () => tryCatch(runSession, failedSession),
    ({ previousCwd, restoreEnv }) =>
      Effect.sync(() => {
        unsubscribeLifecycle?.();
        unsubscribe?.();
        session?.dispose?.();
        process.chdir(previousCwd);
        restoreEnv();
      }),
  );
});

export function runPiAgent(options: PiRunOptions): Promise<PiRunResult> {
  return runPromise(runPiAgentEffect(options));
}
