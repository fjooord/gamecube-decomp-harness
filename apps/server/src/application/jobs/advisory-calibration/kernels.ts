// The node kernels calibration commands run on, each over its own kernel
// database (never the harness's): a temp directory, or `--db <path>`.
// - `live` (only with MODEL_NODES_LIVE=1): the production node kernel (BAML calls through codex-lb, Jev
//   decisions through Pi), pointed at the dedicated database.
// - `fake`: the kernel's offline fakes (plan §7.1): a scripted call engine and
//   the fake classifier, with every production model ref aliased to them, so
//   no model client is constructed and nothing reaches the network.
// Every node nests under one seeded parent run; close() ends that run, its
// session and its container (done/ended, or error), so the trace doctor and
// the viewer see a finished command rather than a pending one.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { KernelDatabase } from "@codecaine-ai/agent-kernel-db";
import type { CreateKernelConfig } from "@codecaine-ai/agent-kernel";
import type { DoctorReport } from "@codecaine-ai/agent-kernel/doctor";
import type { FakeCallRequest, FakeCallResponse, FakeClassifier, FakeScript } from "@codecaine-ai/agent-kernel/model-nodes/testing";

import { MELEE_KERNEL_ID } from "@server/infrastructure/kernel/bridge/config.js";
import { upsertMeleeContainer } from "@server/infrastructure/kernel/bridge/database.js";
import {
  closeDefaultMeleeKernelRuntime,
  createMeleeKernelRuntime,
  getDefaultMeleeKernelRuntime,
  resetDefaultMeleeKernelRuntimeForTests,
} from "@server/infrastructure/kernel/bridge/runtime.js";
import {
  LABEL_ADVISORY_MODEL,
  NODE_CALL_MANIFESTS,
  NODE_CALL_MODEL,
  type NodeFunctionName,
} from "@server/infrastructure/kernel/nodes/functions.js";
import {
  closeNodeKernel,
  getNodeKernel,
  NODE_DECIDE_MODEL,
  type NodeCalls,
  type WorkerNodeKernel,
} from "@server/infrastructure/kernel/nodes/node-kernel.js";

import { applyProcessEnvPatch } from "@server/infrastructure/agent-runtime/runtime/process-env";
import { fromPromise, fromSync, Rejected, runPromise, tryCatch } from "@server/core/shared/run";
import { Data, Effect, Exit, Schema } from "effect";
import { assertLiveOptInEffect } from "./args.js";

/** The live node kernel did not open on the calibration database. */
export class CalibrationKernelError extends Data.TaggedError("CalibrationKernelError")<{ readonly message: string }> {}

/** `try { body } finally { finalizer }`, where a failed finalizer fails the whole, as a throwing finally block did. */
export const tryFinally = <A, E, E2>(body: Effect.Effect<A, E>, finalizer: Effect.Effect<unknown, E2>): Effect.Effect<A, E | E2> =>
  Effect.exit(body).pipe(
    Effect.flatMap((exit) => finalizer.pipe(Effect.andThen(Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause)))),
  );

/** Pi's classifier request, as the kernel's fake classifier receives it (the harness never imports Pi itself). */
type ClassifierContext = Parameters<FakeScript>[0];

export interface FakeEngineScript {
  /** Answers each kernel.call; default: a failed call (`other`). */
  respond?: (request: FakeCallRequest<NodeCalls>) => FakeCallResponse | Promise<FakeCallResponse>;
  /** The probability the fake classifier answers for a bool question; default 0.5. */
  probability?: (context: ClassifierContext, questionId: string) => number;
}

// CalibrationKernelOptions stays a TypeScript type: it uses FakeEngineScript, which stays a TypeScript type.
export interface CalibrationKernelOptions {
  engine: "live" | "fake";
  /** Kernel database file; default a fresh temp directory, removed on close for `fake`, kept for `live`. */
  dbPath?: string;
  /** Names the seeded container and parent run, e.g. "replay" or "calibrate". */
  label: string;
  fake?: FakeEngineScript;
  /**
   * Fixed parent ids, so a later command into the same `dbPath` nests under the
   * same parent: the kernel replays a requestId only for the same request,
   * parent scope included. An existing parent is reopened (running/active)
   * and ended again on close. Default: fresh ids.
   */
  parent?: ParentIds;
}

export interface CalibrationKernel {
  kernel: WorkerNodeKernel;
  engine: "live" | "fake";
  dbPath: string;
  containerId: string;
  parentRunId: string;
  parentSessionId: string;
  /** True when `parent` named a parent this database already held (reopened, not created). */
  reusedParent: boolean;
  /** Fake engines only. */
  classifier?: FakeClassifier;
  /** The trace doctor over this kernel's database. */
  doctor(): Promise<DoctorReport>;
  /**
   * Ends the parent run, session and container (`done`/`ended`/`done`, or
   * `error` for a failed command), flushes, closes, and removes an owned temp
   * directory (fake only).
   */
  close(outcome?: ParentOutcome): Promise<void>;
  /** Ends the parent run, session and container now (once; close() then keeps that outcome), e.g. before running the doctor. */
  finish(outcome: ParentOutcome): Promise<void>;
}

export const ParentOutcome = Schema.Literals(["done", "error"])
export type ParentOutcome = typeof ParentOutcome.Type

interface KernelDbHost {
  db: unknown;
  close(): Promise<void>;
}

export const ParentIds = Schema.Struct({
  containerId: Schema.mutableKey(Schema.String),
  parentRunId: Schema.mutableKey(Schema.String),
  parentSessionId: Schema.mutableKey(Schema.String)
})
export type ParentIds = typeof ParentIds.Type

function seededUuid(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Parent ids fixed by a seed (the command's inputs and engine): a repeat
 * command into the same database nests under the same parent, so its nodes'
 * requestIds replay (the kernel compares the parent scope too).
 */
export function seededParentIds(label: string, seed: string): ParentIds {
  const base = `advisory-calibration ${label}\n${seed}`;
  return {
    containerId: `melee:advisory-calibration-${label}-${createHash("sha256").update(base).digest("hex").slice(0, 12)}`,
    parentRunId: seededUuid(`${base}\nrun`),
    parentSessionId: seededUuid(`${base}\nsession`),
  };
}

const seedParent = (db: unknown, label: string, fixed?: ParentIds) => Effect.gen(function* () {
  const [{ setupPiSessionAndRun }, { getAgentRun, updateAgentRunStatus, updateContainerStatus, updatePiAgentSessionStatus }] = yield* fromPromise(() => Promise.all([
    import("@codecaine-ai/agent-kernel/spawn-pipeline/session"),
    import("@codecaine-ai/agent-kernel-db"),
  ]));
  const containerId = fixed?.containerId ?? `melee:advisory-calibration-${label}-${randomUUID()}`;
  const now = new Date().toISOString();
  yield* fromPromise(() => upsertMeleeContainer(db, {
    id: containerId,
    kernelId: MELEE_KERNEL_ID,
    kind: "session",
    appKey: [containerId],
    parentContainerId: null,
    label: `advisory-calibration ${label}`,
    status: "active",
    workingDir: null,
    phase: null,
    phaseVocabulary: [],
    metadata: {},
    createdAt: now,
    startedAt: now,
  }));
  const parentRunId = fixed?.parentRunId ?? randomUUID();
  const parentSessionId = fixed?.parentSessionId ?? randomUUID();
  if (fixed && (yield* fromPromise(() => getAgentRun(db as KernelDatabase, parentRunId)))) {
    yield* fromPromise(() => updateContainerStatus(db as KernelDatabase, containerId, "active"));
    yield* fromPromise(() => updatePiAgentSessionStatus(db as KernelDatabase, parentSessionId, "active"));
    yield* fromPromise(() => updateAgentRunStatus(db as KernelDatabase, parentRunId, "running"));
    return { containerId, parentRunId, parentSessionId, reused: true };
  }
  yield* fromPromise(() => setupPiSessionAndRun(db as KernelDatabase, {
    piSessionUuid: parentSessionId,
    containerId,
    runId: parentRunId,
    agentName: `advisory-calibration-${label}`,
    trigger: "operator",
  }));
  return { containerId, parentRunId, parentSessionId, reused: false };
});

/** The seeded parent run, its session and its container reach a terminal status together. */
const finishParent = (db: unknown, ids: ParentIds, outcome: ParentOutcome) => Effect.gen(function* () {
  const { updateAgentRunStatus, updateContainerStatus, updatePiAgentSessionStatus } = yield* fromPromise(() => import("@codecaine-ai/agent-kernel-db"));
  const endedAt = new Date().toISOString();
  const kernelDb = db as KernelDatabase;
  yield* fromPromise(() => updateAgentRunStatus(kernelDb, ids.parentRunId, outcome, { endedAt }));
  yield* fromPromise(() => updatePiAgentSessionStatus(kernelDb, ids.parentSessionId, outcome === "done" ? "ended" : "error", endedAt));
  yield* fromPromise(() => updateContainerStatus(kernelDb, ids.containerId, outcome, { endedAt }));
});

const runDoctor = (db: unknown) => Effect.gen(function* () {
  const { runTraceDoctor } = yield* fromPromise(() => import("@codecaine-ai/agent-kernel/doctor"));
  return yield* fromPromise(() => runTraceDoctor(db as Parameters<typeof runTraceDoctor>[0]));
});

function resolveDbPath(dbPath: string | undefined): { path: string; ownedDir: string | null } {
  if (dbPath) {
    const path = resolve(dbPath);
    mkdirSync(dirname(path), { recursive: true });
    return { path, ownedDir: null };
  }
  const dir = mkdtempSync(join(tmpdir(), "advisory-calibration-kernel-"));
  return { path: join(dir, "kernel.db"), ownedDir: dir };
}

interface FakeKernel {
  kernel: WorkerNodeKernel;
  host: KernelDbHost;
  classifier: FakeClassifier;
  dispose: Effect.Effect<void, Rejected>;
}

const openFakeKernel = (opts: CalibrationKernelOptions, dbPath: string): Effect.Effect<FakeKernel, Rejected> => Effect.gen(function* () {
  const [{ createKernel }, testing] = yield* fromPromise(() => Promise.all([
    import("@codecaine-ai/agent-kernel"),
    import("@codecaine-ai/agent-kernel/model-nodes/testing"),
  ]));
  const runtime = yield* fromPromise(() => createMeleeKernelRuntime({ database: { databasePath: dbPath } }));
  const probability = opts.fake?.probability ?? (() => 0.5);
  const classifier = testing.createFakeClassifier();
  classifier.setScript((context) => ({
    answers: Object.fromEntries(
      Object.keys(context.questions).map((id) => [id, { type: "bool" as const, probability: probability(context, id) }]),
    ),
  }));
  const { registry } = yield* fromPromise(() => testing.createFakeClassifierRegistry(classifier));
  const respond =
    opts.fake?.respond ??
    (() => testing.fakeFailure({ kind: "other", message: "no scripted response for this call" }));
  const calls = testing.createFakeCallEngine<NodeCalls>({
    functions: Object.keys(NODE_CALL_MANIFESTS) as NodeFunctionName[],
    manifests: NODE_CALL_MANIFESTS,
    respond,
  });
  const kernel = yield* fromSync(() => createKernel<unknown, NodeCalls>({
    id: MELEE_KERNEL_ID,
    db: runtime.db as NonNullable<CreateKernelConfig["db"]>,
    models: {
      // Every production ref resolves to a fake, so nothing reaches a provider.
      aliases: {
        [NODE_CALL_MODEL]: testing.FAKE_CALL_MODEL_REF,
        [LABEL_ADVISORY_MODEL]: testing.FAKE_CALL_MODEL_REF,
        [NODE_DECIDE_MODEL]: classifier.ref,
        "typesafe/jev-latest": classifier.ref,
      },
      defaults: { call: testing.FAKE_CALL_MODEL_REF, decide: classifier.ref },
    },
    calls: { engine: calls },
    decide: { models: registry },
    nodes: { piModels: testing.fakePiModels() },
  }));
  const fake: FakeKernel = {
    kernel,
    host: { db: runtime.db, close: () => runtime.close() },
    classifier,
    dispose: tryFinally(
      fromPromise(() => kernel.traceWriter.flush()),
      fromSync(() => kernel.dispose()).pipe(Effect.andThen(fromPromise(() => runtime.traceWriter.flush()))),
    ),
  };
  return fake;
});

const LIVE_DB_ENV = "ORCH_AGENT_KERNEL_DB_PATH";

export function openCalibrationKernel(opts: CalibrationKernelOptions): Promise<CalibrationKernel> {
  return runPromise(openCalibrationKernelEffect(opts));
}

export const openCalibrationKernelEffect = (opts: CalibrationKernelOptions) => Effect.gen(function* () {
  // Before any database or client exists.
  if (opts.engine === "live") yield* assertLiveOptInEffect("advisory-calibration");
  const { path: dbPath, ownedDir } = yield* fromSync(() => resolveDbPath(opts.dbPath));
  if (opts.engine === "fake") {
    const fake = yield* openFakeKernel(opts, dbPath);
    const parent = yield* seedParent(fake.host.db, opts.label, opts.parent);
    const { containerId, parentRunId, parentSessionId } = parent;
    let closed = false;
    let finished = false;
    const finish = (outcome: ParentOutcome) => Effect.suspend(() => {
      if (finished) return Effect.void;
      finished = true;
      return finishParent(fake.host.db, parent, outcome);
    });
    const close = (outcome: ParentOutcome) => Effect.suspend(() => {
      if (closed) return Effect.void;
      closed = true;
      return tryFinally(
        finish(outcome).pipe(Effect.andThen(fake.dispose)),
        fromPromise(() => fake.host.close()).pipe(Effect.andThen(fromSync(() => {
          if (ownedDir) rmSync(ownedDir, { recursive: true, force: true });
        }))),
      );
    });
    const opened: CalibrationKernel = {
      kernel: fake.kernel,
      engine: "fake",
      dbPath,
      containerId,
      parentRunId,
      parentSessionId,
      reusedParent: parent.reused,
      classifier: fake.classifier,
      doctor: () => runPromise(runDoctor(fake.host.db)),
      finish: (outcome) => runPromise(finish(outcome)),
      close: (outcome = "done") => runPromise(close(outcome)),
    };
    return opened;
  }

  // Live: the production node kernel, pointed at the dedicated database for this process.
  // The node kernel reads its database path from process.env itself.
  const restoreEnv = applyProcessEnvPatch({ [LIVE_DB_ENV]: dbPath });
  const resetKernels = fromPromise(() => closeNodeKernel()).pipe(
    Effect.andThen(fromPromise(() => closeDefaultMeleeKernelRuntime())),
    Effect.andThen(Effect.sync(() => resetDefaultMeleeKernelRuntimeForTests())),
  );
  yield* resetKernels;
  return yield* tryCatch(
    Effect.gen(function* () {
      const kernel = yield* fromPromise(() => getNodeKernel({ stateDir: dirname(dbPath) }));
      const runtime = yield* fromPromise(() => getDefaultMeleeKernelRuntime({ database: { stateDir: dirname(dbPath) } }));
      if (!kernel || !runtime) return yield* new CalibrationKernelError({ message: "the node kernel is unavailable (kernel runtime disabled?)" });
      if (runtime.databasePath !== dbPath) return yield* new CalibrationKernelError({ message: `the node kernel opened ${runtime.databasePath}, not ${dbPath}` });
      const parent = yield* seedParent(runtime.db, opts.label, opts.parent);
      const { containerId, parentRunId, parentSessionId } = parent;
      let closed = false;
      let finished = false;
      const finish = (outcome: ParentOutcome) => Effect.suspend(() => {
        if (finished) return Effect.void;
        finished = true;
        return finishParent(runtime.db, parent, outcome);
      });
      const close = (outcome: ParentOutcome) => Effect.suspend(() => {
        if (closed) return Effect.void;
        closed = true;
        return tryFinally(
          finish(outcome),
          tryFinally(
            fromPromise(() => closeNodeKernel()),
            fromPromise(() => closeDefaultMeleeKernelRuntime()).pipe(Effect.andThen(Effect.sync(() => {
              resetDefaultMeleeKernelRuntimeForTests();
              restoreEnv();
            }))),
          ),
        );
      });
      const opened: CalibrationKernel = {
        kernel,
        engine: "live",
        dbPath,
        containerId,
        parentRunId,
        parentSessionId,
        reusedParent: parent.reused,
        doctor: () => runPromise(runDoctor(runtime.db)),
        finish: (outcome) => runPromise(finish(outcome)),
        close: (outcome = "done") => runPromise(close(outcome)),
      };
      return opened;
    }),
    (error) => resetKernels.pipe(
      Effect.andThen(Effect.sync(() => restoreEnv())),
      Effect.andThen(Effect.fail(new Rejected({ cause: error }))),
    ),
  );
});
