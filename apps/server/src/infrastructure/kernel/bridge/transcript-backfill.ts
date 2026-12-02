import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import {
  agentRuns as kernelAgentRuns,
  piAgentSessions as kernelPiAgentSessions,
  type NewAgentRun,
  type NewPiAgentSession,
} from "@codecaine-ai/agent-kernel-db";
import {
  EventMapper,
  readJsonlFile,
  runBackfill,
  type BackfillSummary,
  type PiEvent,
  type RunBackfillOptions,
} from "@codecaine-ai/agent-kernel/transcript-recovery";
import { eq } from "drizzle-orm";

import { MELEE_KERNEL_MARKER_CONFIG } from "./config.js";
import { Effect, Schema } from "effect"
import { fromPromise, runPromise } from "@server/core/shared/run";

// The linked package owns a separate Drizzle declaration. Keep its private
// type identity out of this narrow storage adapter.
const agentRuns = kernelAgentRuns as any;
const piAgentSessions = kernelPiAgentSessions as any;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MELEE_AGENT_RUN_NAMESPACE = "56de4ed7-1d44-47ff-8f3b-c5e1b9071f25";

export const MeleeTranscriptBackfillRootSummary = Schema.Struct({
  root: Schema.mutableKey(Schema.String),
  files: Schema.mutableKey(Schema.Number),
  eventsInserted: Schema.mutableKey(Schema.Number),
  eventsSkipped: Schema.mutableKey(Schema.Number),
  piSessionsInserted: Schema.mutableKey(Schema.Number),
  piSessionsSkipped: Schema.mutableKey(Schema.Number),
  agentRunsInserted: Schema.mutableKey(Schema.Number),
  agentRunsSkipped: Schema.mutableKey(Schema.Number),
  warnings: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))
})
export type MeleeTranscriptBackfillRootSummary = typeof MeleeTranscriptBackfillRootSummary.Type

export const MeleeTranscriptBackfillSummary = Schema.Struct({
  files: Schema.mutableKey(Schema.Number),
  eventsInserted: Schema.mutableKey(Schema.Number),
  eventsSkipped: Schema.mutableKey(Schema.Number),
  piSessionsInserted: Schema.mutableKey(Schema.Number),
  piSessionsSkipped: Schema.mutableKey(Schema.Number),
  agentRunsInserted: Schema.mutableKey(Schema.Number),
  agentRunsSkipped: Schema.mutableKey(Schema.Number),
  dryRun: Schema.mutableKey(Schema.Boolean),
  roots: Schema.mutableKey(Schema.mutable(Schema.Array(MeleeTranscriptBackfillRootSummary)))
})
export type MeleeTranscriptBackfillSummary = typeof MeleeTranscriptBackfillSummary.Type

export interface MeleeTranscriptBackfillIdentityStore {
  hasPiSession(db: unknown, id: string): Promise<boolean>;
  hasAgentRun(db: unknown, id: string): Promise<boolean>;
  insertPiSession(db: unknown, row: NewPiAgentSession): Promise<boolean>;
  insertAgentRun(db: unknown, row: NewAgentRun): Promise<boolean>;
}

export interface RunMeleeTranscriptBackfillOptions {
  db: unknown;
  roots: string[];
  batchSize?: number;
  dryRun?: boolean;
  log?: (message: string) => void;
  /** Test seam. Production callers use the default kernel and database ports. */
  ports?: {
    backfill?: (options: RunBackfillOptions) => Promise<BackfillSummary>;
    identityStore?: MeleeTranscriptBackfillIdentityStore;
  };
}

interface RecoveredIdentity {
  piSession: NewPiAgentSession;
  agentRun: NewAgentRun;
}

function stableUuid(namespace: string, name: string): string {
  const namespaceBytes = Buffer.from(namespace.replaceAll("-", ""), "hex");
  const hash = createHash("sha1").update(namespaceBytes).update(name).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes.readUInt8(6) & 0x0f) | 0x50;
  bytes[8] = (bytes.readUInt8(8) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function findLastEvent(
  events: PiEvent[],
  predicate: (event: PiEvent) => boolean,
): PiEvent | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event && predicate(event)) return event;
  }
  return undefined;
}

/** Every .jsonl file under `root`. A directory that cannot be read is skipped. */
const enumerateJsonl = Effect.fn("enumerateJsonl")(function* (root: string) {
  const files: string[] = [];
  const pending = [root];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    const directory = dir;
    const entries = yield* fromPromise(() => readdir(directory, { withFileTypes: true })).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!entries) continue;
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
    }
  }
  return files.sort();
});

function recoverIdentity(events: PiEvent[]): RecoveredIdentity | null {
  const session = events.find((event) => event.type === "session");
  const binding = events.find(
    (event) => event.type === "custom" && event.customType === MELEE_KERNEL_MARKER_CONFIG.sessionBinding,
  );
  if (!session || !binding || binding.type !== "custom") return null;

  const containerId = stringValue(binding.data.containerId);
  if (!containerId || !(containerId.startsWith("melee:") || UUID_RE.test(containerId))) return null;

  const lifecycle = events.filter(
    (event) => event.type === "custom" && event.customType === MELEE_KERNEL_MARKER_CONFIG.lifecycle,
  );
  const start = lifecycle.find(
    (event) => event.type === "custom" && event.data.phase === "agent_start",
  );
  const end = findLastEvent(lifecycle,
    (event) => event.type === "custom" && event.data.phase === "agent_end",
  );
  const modelChange = findLastEvent(events, (event) => event.type === "model_change");
  const modelMessage = findLastEvent(
    events,
    (event) => event.type === "message" && event.message.role === "assistant" && Boolean(event.message.model),
  );
  const errored = events.some(
    (event) =>
      (event.type === "message" && event.message.role === "assistant" && event.message.stopReason === "error") ||
      (event.type === "custom" &&
        event.customType === MELEE_KERNEL_MARKER_CONFIG.lifecycle &&
        event.data.stopReason === "error"),
  );
  const startedAt = start?.timestamp ?? session.timestamp;
  const endedAt = end?.timestamp;
  const agentName = stringValue(binding.data.agentName) ?? stringValue(binding.data.role) ?? "pi-agent";
  const displayLabel = stringValue(binding.data.displayLabel) ?? agentName;
  const phase = stringValue(binding.data.phase);
  const runNumber = numberValue(binding.data.runNumber) ?? 1;
  const runId =
    stringValue(binding.data.runId) ??
    stringValue(binding.data.agentRunId) ??
    stableUuid(MELEE_AGENT_RUN_NAMESPACE, `pi-session:${session.id}\nrun:${runNumber}`);
  const inputTokens = end?.type === "custom" ? numberValue(end.data.inputTokens) ?? 0 : 0;
  const outputTokens = end?.type === "custom" ? numberValue(end.data.outputTokens) ?? 0 : 0;

  return {
    piSession: {
      id: session.id,
      containerId,
      agentName,
      displayLabel,
      model:
        modelChange?.type === "model_change"
          ? modelChange.modelId
          : modelMessage?.type === "message"
            ? modelMessage.message.model ?? "unknown"
            : "unknown",
      status: errored ? "error" : "ended",
      phase,
      usageInputTokens: inputTokens,
      usageOutputTokens: outputTokens,
      createdAt: startedAt,
      endedAt,
    },
    agentRun: {
      id: runId,
      piSessionId: session.id,
      containerId,
      agentName,
      trigger: "system",
      displayLabel,
      phase,
      status: errored ? "error" : "done",
      usageInputTokens: inputTokens,
      usageOutputTokens: outputTokens,
      startedAt,
      endedAt,
    },
  };
}

/** Run a store query for the identity store's Promise contract: true when it returned a row. */
const anyRow = (query: () => Promise<unknown[]>): Promise<boolean> =>
  runPromise(fromPromise(query).pipe(Effect.map((rows) => rows.length > 0)));

const defaultIdentityStore: MeleeTranscriptBackfillIdentityStore = {
  hasPiSession: (db, id) =>
    anyRow(() => (db as any).select({ id: piAgentSessions.id })
      .from(piAgentSessions).where(eq(piAgentSessions.id, id)).limit(1)),
  hasAgentRun: (db, id) =>
    anyRow(() => (db as any).select({ id: agentRuns.id })
      .from(agentRuns).where(eq(agentRuns.id, id)).limit(1)),
  insertPiSession: (db, row) =>
    anyRow(() => (db as any).insert(piAgentSessions).values(row)
      .onConflictDoNothing({ target: piAgentSessions.id }).returning({ id: piAgentSessions.id })),
  insertAgentRun: (db, row) =>
    anyRow(() => (db as any).insert(agentRuns).values(row)
      .onConflictDoNothing({ target: agentRuns.id }).returning({ id: agentRuns.id })),
};

const dryRunBackfill = Effect.fn("dryRunBackfill")(function* (files: string[]) {
  const summary: BackfillSummary = {
    filesProcessed: 0,
    eventsMapped: 0,
    eventsInserted: 0,
    eventsSkipped: 0,
    warnings: [],
  };
  for (const file of files) {
    const { events, malformedLines, truncatedTail } = yield* fromPromise(() => readJsonlFile(file));
    const mapper = new EventMapper({
      sessionBinding: { customType: MELEE_KERNEL_MARKER_CONFIG.sessionBinding },
      lifecycleCustomType: MELEE_KERNEL_MARKER_CONFIG.lifecycle,
      subagentLinkCustomType: MELEE_KERNEL_MARKER_CONFIG.subagentLink,
      acceptContainerId: (id) => id.startsWith("melee:") || UUID_RE.test(id),
    });
    for (const event of events) summary.eventsMapped += mapper.map(event).traceEvents.length;
    if (malformedLines) summary.warnings.push(`${file}: skipped ${malformedLines} malformed line(s)`);
    if (truncatedTail) summary.warnings.push(`${file}: ignored partial last line`);
    if (mapper.hasPending()) summary.warnings.push(`${file}: ${mapper.pendingCount()} unbound event(s) dropped`);
    summary.filesProcessed++;
  }
  summary.eventsInserted = summary.eventsMapped;
  return summary;
});

const runMeleeTranscriptBackfillEffect = Effect.fn("runMeleeTranscriptBackfill")(function* (
  options: RunMeleeTranscriptBackfillOptions,
) {
  const identityStore = options.ports?.identityStore ?? defaultIdentityStore;
  const backfill = options.ports?.backfill ?? runBackfill;
  const rootFiles = yield* Effect.forEach(
    options.roots,
    (root) => enumerateJsonl(root).pipe(Effect.map((files) => ({ root, files }))),
    { concurrency: "unbounded" },
  );

  const recoverFileIdentity = (file: string, counts: Record<
    "piSessionsInserted" | "piSessionsSkipped" | "agentRunsInserted" | "agentRunsSkipped",
    number
  >) =>
    Effect.gen(function* () {
      const { events } = yield* fromPromise(() => readJsonlFile(file));
      const identity = recoverIdentity(events);
      if (!identity) return;
      const sessionExists = yield* fromPromise(() => identityStore.hasPiSession(options.db, identity.piSession.id));
      if (sessionExists) counts.piSessionsSkipped++;
      else if (options.dryRun || (yield* fromPromise(() => identityStore.insertPiSession(options.db, identity.piSession)))) {
        counts.piSessionsInserted++;
      } else counts.piSessionsSkipped++;

      const runExists = yield* fromPromise(() => identityStore.hasAgentRun(options.db, identity.agentRun.id));
      if (runExists) counts.agentRunsSkipped++;
      else if (options.dryRun || (yield* fromPromise(() => identityStore.insertAgentRun(options.db, identity.agentRun)))) {
        counts.agentRunsInserted++;
      } else counts.agentRunsSkipped++;
    });

  const roots = yield* Effect.forEach(
    rootFiles,
    ({ root, files }) =>
      Effect.gen(function* () {
        options.log?.(`Backfilling ${files.length} transcript(s) under ${root}`);
        const db = options.db as RunBackfillOptions["db"];
        const eventSummary = options.dryRun
          ? yield* dryRunBackfill(files)
          : yield* fromPromise(() =>
              backfill({
                files,
                ...(db === undefined ? {} : { db }),
                ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
                acceptContainerId: (id) => id.startsWith("melee:") || UUID_RE.test(id),
                mapper: {
                  sessionBinding: { customType: MELEE_KERNEL_MARKER_CONFIG.sessionBinding },
                  lifecycleCustomType: MELEE_KERNEL_MARKER_CONFIG.lifecycle,
                  subagentLinkCustomType: MELEE_KERNEL_MARKER_CONFIG.subagentLink,
                },
              }),
            );

        const counts = { piSessionsInserted: 0, piSessionsSkipped: 0, agentRunsInserted: 0, agentRunsSkipped: 0 };
        yield* Effect.forEach(files, (file) => recoverFileIdentity(file, counts), {
          concurrency: "unbounded",
          discard: true,
        });

        const rootSummary: MeleeTranscriptBackfillRootSummary = {
          root,
          files: files.length,
          eventsInserted: eventSummary.eventsInserted,
          eventsSkipped: eventSummary.eventsSkipped,
          ...counts,
          warnings: eventSummary.warnings,
        };
        return rootSummary;
      }),
    { concurrency: "unbounded" },
  );

  const summary: MeleeTranscriptBackfillSummary = {
    files: roots.reduce((sum, root) => sum + root.files, 0),
    eventsInserted: roots.reduce((sum, root) => sum + root.eventsInserted, 0),
    eventsSkipped: roots.reduce((sum, root) => sum + root.eventsSkipped, 0),
    piSessionsInserted: roots.reduce((sum, root) => sum + root.piSessionsInserted, 0),
    piSessionsSkipped: roots.reduce((sum, root) => sum + root.piSessionsSkipped, 0),
    agentRunsInserted: roots.reduce((sum, root) => sum + root.agentRunsInserted, 0),
    agentRunsSkipped: roots.reduce((sum, root) => sum + root.agentRunsSkipped, 0),
    dryRun: options.dryRun ?? false,
    roots,
  };
  return summary;
});

export { runMeleeTranscriptBackfillEffect };

export function runMeleeTranscriptBackfill(
  options: RunMeleeTranscriptBackfillOptions,
): Promise<MeleeTranscriptBackfillSummary> {
  return runPromise(runMeleeTranscriptBackfillEffect(options));
}
