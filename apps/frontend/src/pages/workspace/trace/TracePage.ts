/**
 * The Trace section: the kernel traces recorded for this game, and the
 * selected one in the kernel trace viewer. The page selects `?traceId=` (a
 * trace or container id) at load, else a running trace, else the first; a
 * pick writes the selection back into the URL.
 */
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import type { KernelTraceSessionDetail, KernelTraceSessionSummary } from "@codecaine-ai/agent-kernel-viewer-core";
import { KERNEL_TRACE_READ_PATHS } from "@codecaine-ai/agent-kernel-viewer-core";
import { Effect, Layer, Schema, Stream } from "effect";
import { fetchJsonEffect, type ApiError, type KernelStatusPayload } from "@/lib/api";
import { asObject, text } from "@/lib/format";
import type { Rejected } from "@/lib/run";
import { WorkspacePageEvents, WorkspacePageProps } from "@/pages/workspace/_lib/page";
import { traceSelectionUrl } from "./game-event-model";
import { TraceDetailViewer } from "./TraceDetailViewer";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The trace list and one trace's detail, from the kernel API, kept by identity. */
const TraceSessionList = Schema.declare(
  (value: unknown): value is ReadonlyArray<KernelTraceSessionSummary> => Array.isArray(value),
  { identifier: "KernelTraceSessionList" },
);
const TraceSessionDetail = Schema.declare(
  (value: unknown): value is KernelTraceSessionDetail => isRecord(value),
  { identifier: "KernelTraceSessionDetail" },
);

const TracePageModel = Schema.Struct({
  sessions: TraceSessionList,
  selectedId: Schema.NullOr(Schema.String),
  detail: Schema.NullOr(TraceSessionDetail),
  loading: Schema.Boolean,
  error: Schema.String,
});

export const TracePageMessage = UiSchema.TaggedEnum({
  ChangedGame: { gameId: Schema.String },
  SucceededLoadTraceSessions: { sessions: TraceSessionList, selectedId: Schema.NullOr(Schema.String) },
  FailedLoadTraceSessions: { error: Schema.String },
  SucceededLoadTraceDetail: { detail: TraceSessionDetail },
  FailedLoadTraceDetail: { error: Schema.String },
  ClickedTrace: { id: Schema.String, sessionId: Schema.NullOr(Schema.String), containerId: Schema.NullOr(Schema.String) },
});

/** The failure as the React page printed it: String() of what the request rejected with. */
const failureText = (error: ApiError | Rejected): string => String(error._tag === "Rejected" ? error.cause : error);

const gameOfTrace = (trace: KernelTraceSessionSummary): string => {
  const metadata = asObject(trace.metadata);
  return text(metadata.gameId, text(metadata.game_id));
};

/** The traces of one game, and the one to select: `?traceId=`, else a running trace, else the first. */
export class LoadTraceSessions extends Command.Service<LoadTraceSessions>()("trace/LoadTraceSessions", {
  args: { gameId: Schema.String },
  success: TracePageMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ gameId }) =>
      Effect.gen(function*() {
        const status = yield* fetchJsonEffect<KernelStatusPayload>("/api/kernel/status");
        const result = status.enabled
          ? yield* fetchJsonEffect<{ trace_sessions: KernelTraceSessionSummary[] }>(KERNEL_TRACE_READ_PATHS.listTraceSessions)
          : { trace_sessions: [] };
        const rows = result.trace_sessions.filter((trace) => gameOfTrace(trace) === gameId);
        const requestedId = new URLSearchParams(window.location.search).get("traceId");
        const selected = rows.find((trace) => trace.id === requestedId || trace.containerId === requestedId)
          ?? rows.find((trace) => trace.status === "running")
          ?? rows[0];
        return TracePageMessage.SucceededLoadTraceSessions({ sessions: rows, selectedId: selected?.id ?? null });
      }).pipe(Effect.catch((error) => Effect.succeed(TracePageMessage.FailedLoadTraceSessions({ error: failureText(error) }))));
  }));
}

export class LoadTraceDetail extends Command.Service<LoadTraceDetail>()("trace/LoadTraceDetail", {
  args: { id: Schema.String },
  success: TracePageMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ id }) =>
      fetchJsonEffect<KernelTraceSessionDetail>(KERNEL_TRACE_READ_PATHS.traceSessionDetail(id)).pipe(
        Effect.match({
          onSuccess: (detail) => TracePageMessage.SucceededLoadTraceDetail({ detail }),
          onFailure: (error) => TracePageMessage.FailedLoadTraceDetail({ error: failureText(error) }),
        }),
      );
  }));
}

/** Writes the picked trace into the page URL, so a reload opens it again. */
export const ReplaceTraceUrl = Command.make(
  "ReplaceTraceUrl",
  { args: { sessionId: Schema.NullOr(Schema.String), traceId: Schema.String, containerId: Schema.NullOr(Schema.String) } },
  (selection) =>
    Effect.sync(() => {
      window.history.replaceState(null, "", traceSelectionUrl(window.location.href, selection));
      return Component.noop;
    }),
);

const TracePageDef = Html.component({
  name: "TracePage",
  props: WorkspacePageProps,
  model: TracePageModel,
  message: TracePageMessage,
  events: WorkspacePageEvents,
});

export const TracePageNoDeps = TracePageDef.make({
  init: () => ({ sessions: [], selectedId: null, detail: null, loading: true, error: "" }),
  update: {
    ChangedGame: ($, { gameId }) => $.evolve({ loading: true, error: "" }).run(LoadTraceSessions.make({ gameId })),
    SucceededLoadTraceSessions: ($, { selectedId, sessions }) =>
      selectedId === null
        ? $.evolve({ sessions, selectedId, detail: null, loading: false })
        : $.evolve({ sessions, selectedId }).run(LoadTraceDetail.make({ id: selectedId })),
    FailedLoadTraceSessions: ($, { error }) => $.evolve({ error, loading: false }),
    SucceededLoadTraceDetail: ($, { detail }) => $.evolve({ detail, loading: false }),
    FailedLoadTraceDetail: ($, { error }) => $.evolve({ error, loading: false }),
    ClickedTrace: ($, { containerId, id, sessionId }) =>
      $.evolve({ selectedId: id, loading: true, error: "" })
        .run(ReplaceTraceUrl.make({ sessionId, traceId: id, containerId }))
        .run(LoadTraceDetail.make({ id })),
  },
  // The traces belong to the game the page shows: another game loads its own.
  subscriptions: ($) => [
    Subscription.make("game", text($.props.view.game?.id, $.props.form.gameId), (gameId) =>
      Stream.make(TracePageMessage.ChangedGame({ gameId }))),
  ],
  view: (h, model) =>
    h.div.class("kernel-reference-workspace min-h-0 flex-1 overflow-auto bg-background p-4 font-sans text-foreground").children(
      model.error ? h.p.key("error").attr("role", "alert").class("text-down").children(model.error) : null,
      h.section.key("traces").class("grid min-h-full grid-cols-1 gap-4 xl:grid-cols-[300px_minmax(0,1fr)]").children(
        h.aside.class("grid content-start gap-2 overflow-auto rounded border border-border bg-card p-3").children(
          h.h2.class("text-sm font-bold").children("Game Traces"),
          model.sessions.map((trace) =>
            h.button
              .key(trace.id)
              .class(`border p-3 text-left ${model.selectedId === trace.id ? "border-primary" : "border-border"}`)
              .on("click", TracePageMessage.ClickedTrace({
                id: trace.id,
                sessionId: text(asObject(trace.metadata).sessionId) || null,
                containerId: trace.containerId ?? null,
              }))
              .attr("type", "button")
              .children(h.span.class("block truncate").children(trace.id), h.span.class("text-xs text-muted-foreground").children(trace.status))
          ),
          !model.loading && !model.sessions.length ? h.p.children("No kernel traces recorded for this game.") : null,
        ),
        h.div.class("min-h-[520px] overflow-hidden").children(
          model.loading && !model.detail
            ? h.p.attr("role", "status").children("Loading kernel trace...")
            : model.detail
            ? TraceDetailViewer(h, { detail: model.detail })
            : h.p.children("Select a trace."),
        ),
      ),
    ),
});

export const TracePage = TracePageNoDeps.pipe(Component.provide(Layer.mergeAll(LoadTraceSessions.layer, LoadTraceDetail.layer)));
