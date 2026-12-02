import {
  newEventId,
  SYSTEM_USER_ID,
  TraceLevel,
  TraceSource,
  type EventData,
  type EventType,
  type TraceEvent,
} from "@codecaine-ai/agent-kernel-protocol";
import { Effect } from "effect";
import { fromPromise, Rejected, runPromise } from "@server/core/shared/run";

export type TraceEventBatchInsertPort = (events: TraceEvent[]) => Promise<number>;

export interface CreateMeleeTraceWriterOptions {
  insertBatch: TraceEventBatchInsertPort;
  userId?: string;
  now?: () => string;
  newEventId?: () => string;
}

export interface AppTraceEventInput {
  appSessionId: string;
  containerId?: string;
  type: EventType | string;
  eventData: EventData;
  traceLevel?: TraceLevel;
  agentId?: string;
  spanId?: string;
  parentEventId?: string;
  timestamp?: string;
  userId?: string;
}

export class MeleeTraceWriter {
  private readonly insertBatch: TraceEventBatchInsertPort;
  private readonly userId: string;
  private readonly now: () => string;
  private readonly createId: () => string;
  private readonly outstandingInserts = new Set<Promise<number>>();

  constructor(options: CreateMeleeTraceWriterOptions) {
    this.insertBatch = options.insertBatch;
    this.userId = options.userId ?? SYSTEM_USER_ID;
    this.now = options.now ?? (() => new Date().toISOString());
    this.createId = options.newEventId ?? newEventId;
  }

  createAppEvent(input: AppTraceEventInput): TraceEvent {
    return {
      eventId: this.createId(),
      // The live envelope is container-first. Keep the harness app-session
      // correlation in payload metadata until its callers migrate fully.
      containerId: input.containerId ?? input.appSessionId,
      userId: input.userId ?? this.userId,
      type: input.type as TraceEvent["type"],
      source: TraceSource.APP,
      traceLevel: input.traceLevel ?? TraceLevel.PROCESSING,
      eventData: {
        ...input.eventData,
        appSessionId: input.appSessionId,
      } as EventData,
      timestamp: input.timestamp ?? this.now(),
      ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
      ...(input.spanId !== undefined ? { spanId: input.spanId } : {}),
      ...(input.parentEventId !== undefined ? { parentEventId: input.parentEventId } : {}),
    };
  }

  /** Insert one event or a batch. flush() waits for every insert still in flight. */
  submitEffect(events: TraceEvent | TraceEvent[]): Effect.Effect<number, Rejected> {
    return Effect.suspend(() => {
      const batch = Array.isArray(events) ? events : [events];
      const insert = this.insertBatch(batch);
      this.outstandingInserts.add(insert);
      return fromPromise(() => insert).pipe(
        Effect.ensuring(Effect.sync(() => this.outstandingInserts.delete(insert))),
      );
    });
  }

  submit(events: TraceEvent | TraceEvent[]): Promise<number> {
    return runPromise(this.submitEffect(events));
  }

  /** Wait for the inserts in flight. It fails with the reason of the first failed insert. */
  flushEffect(): Effect.Effect<void, Rejected> {
    return fromPromise(() => Promise.allSettled(this.outstandingInserts)).pipe(
      Effect.flatMap((results) => {
        const failed = results.find(
          (result): result is PromiseRejectedResult => result.status === "rejected",
        );
        return failed ? Effect.fail(new Rejected({ cause: failed.reason })) : Effect.void;
      }),
    );
  }

  flush(): Promise<void> {
    return runPromise(this.flushEffect());
  }

  submitAppEventEffect(input: AppTraceEventInput): Effect.Effect<TraceEvent, Rejected> {
    return Effect.suspend(() => {
      const event = this.createAppEvent(input);
      return this.submitEffect(event).pipe(Effect.as(event));
    });
  }

  submitAppEvent(input: AppTraceEventInput): Promise<TraceEvent> {
    return runPromise(this.submitAppEventEffect(input));
  }
}

export function createMeleeTraceWriter(
  options: CreateMeleeTraceWriterOptions,
): MeleeTraceWriter {
  return new MeleeTraceWriter(options);
}
