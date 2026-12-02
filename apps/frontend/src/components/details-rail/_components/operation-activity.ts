/**
 * The last operation the UI server ran (a sync, handoff or QA) and its steps,
 * or the sync in progress. While the operation runs, a one-second tick
 * re-renders it so the elapsed times count up.
 */
import { Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema, Stream } from "effect";
import { DashboardValue } from "@/domain/values";
import { asArray, asObject, text, type Dashboard } from "@/lib/format";
import { formatElapsed } from "../_lib/time";

const operationStepGlyph: Record<string, { className: string; glyph: string }> = {
  done: { className: "text-up", glyph: "✓" },
  running: { className: "text-fg", glyph: "▸" },
  failed: { className: "text-down", glyph: "✕" },
  skipped: { className: "text-dim", glyph: "–" },
  pending: { className: "text-dim", glyph: "·" },
};
const pendingGlyph = { className: "text-dim", glyph: "·" };

const SYNC_RUNNING = ["requested", "ingesting", "reconciling", "validating", "validated", "publishing"];

const operationOf = (dashboard: Dashboard | null) => asObject(asObject(dashboard?.process).operation);

const OperationActivityProps = Schema.Struct({ dashboard: Schema.NullOr(DashboardValue) });

const OperationActivityMessage = UiSchema.TaggedEnum({ Ticked: {} });

const OperationActivityDef = Html.component({
  name: "OperationActivity",
  props: OperationActivityProps,
  model: Schema.Struct({ ticks: Schema.Number }),
  message: OperationActivityMessage,
});

export const OperationActivity = OperationActivityDef.make({
  init: () => ({ ticks: 0 }),
  update: {
    Ticked: ($) => $.evolve({ ticks: (n) => n + 1 }),
  },
  subscriptions: ($) => [
    text(operationOf($.props.dashboard).status) === "running" &&
    Subscription.make("tick", "1 second", (interval) =>
      Stream.tick(interval).pipe(Stream.drop(1), Stream.map(() => OperationActivityMessage.Ticked()))),
  ],
  view: (h) => {
    const dashboard = h.props.dashboard;
    const operation = operationOf(dashboard);
    const sync = asObject(asObject(dashboard?.harnessState).sync);
    const syncStatus = text(sync.status);
    const running = text(operation.status) === "running";
    if (!operation.name) {
      if (SYNC_RUNNING.includes(syncStatus)) {
        const syncId = text(sync.workflow_id);
        return h.div.class("mb-3 border border-line bg-card px-2.5 py-2 text-xs text-fg").children(
          `Sync ${syncStatus} in progress${syncId ? ` · ${syncId}` : ""}`,
        );
      }
      return h.div.class("mb-3 border border-line bg-card px-2.5 py-2 text-xs text-dim").children(
        "No sync, handoff, or QA operation has run since the UI server started.",
      );
    }

    const steps = asArray(operation.steps).map(asObject);
    const status = text(operation.status);
    const elapsed = formatElapsed(operation.startedAt, running ? undefined : operation.endedAt);
    return h.div.class("mb-3 border border-line bg-card px-2.5 py-2").children(
      h.div.class("mb-1.5 flex items-center justify-between gap-2").children(
        h.span.class("text-[10px] font-bold uppercase tracking-[0.1em] text-soft").children(text(operation.label, "Activity")),
        h.span.class(`text-xs ${status === "failed" ? "text-down" : status === "done" ? "text-up" : "text-fg"}`).children(
          running ? `running · ${elapsed}` : `${status} · ${elapsed}`,
        ),
      ),
      h.div.class("grid gap-1").children(
        steps.map((step) => {
          const stepStatus = text(step.status, "pending");
          const tone = operationStepGlyph[stepStatus] ?? pendingGlyph;
          const stepElapsed = step.startedAt ? formatElapsed(step.startedAt, stepStatus === "running" ? undefined : step.endedAt) : "";
          return h.div.key(text(step.name)).class("grid grid-cols-[14px_minmax(0,1fr)_auto] items-baseline gap-2 text-xs").children(
            h.span.class(tone.className).children(tone.glyph),
            h.span
              .class(`min-w-0 overflow-hidden text-ellipsis whitespace-nowrap ${
                stepStatus === "running" ? "text-fg" : stepStatus === "pending" || stepStatus === "skipped" ? "text-dim" : "text-soft"
              }`)
              .children(text(step.name), step.detail ? h.span.class("text-dim").children(` — ${text(step.detail)}`) : null),
            h.span.class("whitespace-nowrap text-dim").children(stepElapsed),
          );
        }),
      ),
      status === "failed" && operation.error
        ? h.p.class("mt-2 mb-0 break-words text-xs text-down").attr("title", text(operation.error)).children(text(operation.error).slice(0, 400))
        : null,
      status === "failed" && operation.next
        ? h.p.class("mt-1.5 mb-0 break-words text-xs text-soft").children(
          h.span.class("font-semibold uppercase tracking-[0.08em] text-dim").children("Next "),
          text(operation.next),
        )
        : null,
    );
  },
});
