import { resolve } from "node:path";
import { Schema } from "effect"

export const MELEE_KERNEL_ID = "melee-decomp-orchestrator";
export const MELEE_KERNEL_DISPLAY_NAME = "Melee Decomp Orchestrator";
export const MELEE_DASHBOARD_PROCESS_NAME = "melee-live";

export const MeleeKernelMarkerConfig = Schema.Struct({
  sessionBinding: Schema.mutableKey(Schema.String),
  lifecycle: Schema.mutableKey(Schema.String),
  subagentLink: Schema.mutableKey(Schema.String)
})
export type MeleeKernelMarkerConfig = typeof MeleeKernelMarkerConfig.Type

export const MELEE_KERNEL_MARKER_CONFIG = Object.freeze({
  sessionBinding: "agent-kernel:session-binding",
  lifecycle: "agent-kernel:pi-lifecycle",
  subagentLink: "agent-kernel:subagent-link",
} satisfies MeleeKernelMarkerConfig);

export const DEFAULT_PI_SESSIONS_DIR_NAME = ".pi-sessions";

export const MeleeKernelBridgeConfig = Schema.Struct({
  kernelId: Schema.mutableKey(Schema.String),
  displayName: Schema.mutableKey(Schema.String),
  processName: Schema.mutableKey(Schema.String),
  workingDir: Schema.mutableKey(Schema.String),
  piSessionsDir: Schema.mutableKey(Schema.String),
  markerConfig: Schema.mutableKey(MeleeKernelMarkerConfig),
  appBaseUrl: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  appTraceUrlTemplate: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  genericTraceUrlTemplate: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  metadata: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))
})
export type MeleeKernelBridgeConfig = typeof MeleeKernelBridgeConfig.Type

// TODO(port:S-STRUCT) CreateMeleeKernelBridgeConfigInput stays a TypeScript type: it uses the generic type `Partial<MeleeKernelMarkerConfig>`.
export interface CreateMeleeKernelBridgeConfigInput {
  kernelId?: string;
  displayName?: string;
  processName?: string;
  workingDir?: string;
  piSessionsDir?: string;
  markerConfig?: Partial<MeleeKernelMarkerConfig>;
  appBaseUrl?: string | null;
  appTraceUrlTemplate?: string | null;
  genericTraceUrlTemplate?: string | null;
  metadata?: Record<string, unknown>;
}

export function createMeleeKernelBridgeConfig(
  input: CreateMeleeKernelBridgeConfigInput = {},
): MeleeKernelBridgeConfig {
  const workingDir = input.workingDir ?? process.cwd();
  const piSessionsDir = input.piSessionsDir ?? resolve(workingDir, DEFAULT_PI_SESSIONS_DIR_NAME);

  return {
    kernelId: input.kernelId ?? MELEE_KERNEL_ID,
    displayName: input.displayName ?? MELEE_KERNEL_DISPLAY_NAME,
    processName: input.processName ?? MELEE_DASHBOARD_PROCESS_NAME,
    workingDir,
    piSessionsDir,
    markerConfig: {
      ...MELEE_KERNEL_MARKER_CONFIG,
      ...input.markerConfig,
    },
    appBaseUrl: input.appBaseUrl ?? null,
    appTraceUrlTemplate: input.appTraceUrlTemplate ?? null,
    genericTraceUrlTemplate: input.genericTraceUrlTemplate ?? null,
    metadata: {
      processName: input.processName ?? MELEE_DASHBOARD_PROCESS_NAME,
      ...input.metadata,
    },
  };
}
