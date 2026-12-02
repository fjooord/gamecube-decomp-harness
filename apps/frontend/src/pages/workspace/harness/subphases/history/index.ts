import type { Html } from "@effect/ui/html";
import { EmptyState, InfoRows, PanelSection, PanelTitle } from "@/components/primitives";
import { AlertTriangle } from "@/icons";
import { asArray, asObject, clock, type Dashboard, num, pct, shortId, text } from "@/lib/format";
import { prettyStatus } from "@/pages/workspace/_lib/model";
import type { HarnessView } from "@/pages/workspace/_lib/types";
import { HarnessTimeline } from "@/pages/workspace/harness/timeline";

/** The History view: boundaries, the latest save point, PR intake, run recoveries and epoch checkpoints. */
export const RunHistoryPage = <M>(h: Html.H<M>, { dashboard, view }: { readonly dashboard: Dashboard | null; readonly view: HarnessView }) => {
  const epochs = asArray(dashboard?.epochs).map(asObject).slice(-12).reverse();
  const savePoint = asObject(asObject(dashboard?.campaign).savePoint);
  const recoveryPoints = view.harnessState?.run?.recovery_points ?? [];
  return h.div.class("grid gap-4").children(
    HarnessTimeline(h, { entries: view.harnessState?.timeline ?? [] }).key("timeline"),
    h.div.key("cards").class("grid grid-cols-1 gap-4 @[760px]:grid-cols-2").children(
      PanelSection(h, {
        children: [
          PanelTitle(h, { children: "Latest Save Point" }).key("title"),
          InfoRows(h, {
            rows: [
              ["Commit", text(savePoint.commit_sha, "-")],
              ["Trigger", text(savePoint.trigger_kind, "-")],
              ["Branch", text(savePoint.branch, view.branchLabel)],
              ["Matched", savePoint.matched_code_percent != null ? pct(savePoint.matched_code_percent) : "-"],
            ],
          }).key("rows"),
        ],
      }).key("save-point"),
      PanelSection(h, {
        children: [
          PanelTitle(h, { children: "PR Intake" }).key("title"),
          InfoRows(h, {
            rows: [
              ["Tracked PRs", num(view.prRecords.length)],
              ["Unresolved", num(view.prRecords.filter((record) => !["merged", "closed"].includes(record.status)).length)],
              ["Upstream", Number.isFinite(view.prSummary.upstreamOpen) ? num(view.prSummary.upstreamOpen) : "unknown"],
            ],
          }).key("rows"),
        ],
      }).key("pr-intake"),
    ),
    recoveryPoints.length
      ? PanelSection(h, {
        className: "border-warn/70 bg-warn/5",
        children: [
          h.div.key("head").class("mb-3 flex items-center gap-2 text-warn").children(
            AlertTriangle(h, { size: 16 }),
            PanelTitle(h, { className: "mb-0 text-warn", children: "Run Recovery Boundaries" }),
          ),
          h.ol.key("list").class("m-0 grid gap-2 p-0").children(
            [...recoveryPoints].reverse().map((point) =>
              h.li.key(point.event_id).class("list-none border border-warn/60 border-l-4 bg-ink/30 px-3 py-2").children(
                h.div.key("head").class("flex flex-wrap items-center justify-between gap-2").children(
                  h.strong.key("status").class("text-sm text-warn").children(`Run recovered → ${prettyStatus(point.resulting_status, "unknown")}`),
                  h.time.key("time").class("text-[11px] text-soft").attr("datetime", point.occurred_at).children(clock(point.occurred_at)),
                ),
                h.div.key("reason").class("mt-1 text-xs text-soft").children(point.recovery_reason || "Recovery reason not recorded"),
                h.div.key("event").class("mt-1 text-[11px] text-dim").children(
                  `Event ${point.sequence} · ${shortId(point.event_id)} · cancelled ${num(point.cancelled_claim_ids.length)} claims / ${num(point.cancelled_operation_ids.length)} operations`,
                ),
              )
            ),
          ),
        ],
      }).key("recovery")
      : null,
    PanelSection(h, {
      children: [
        PanelTitle(h, { children: "Epoch Checkpoints" }).key("title"),
        epochs.length === 0
          ? EmptyState(h, { children: "No epoch checkpoints recorded for the visible run." }).key("empty")
          : h.div.key("list").class("overflow-hidden border border-line bg-card").children(
            epochs.map((epoch) =>
              h.div
                .key(text(epoch.id, text(epoch.createdAt)))
                .class("grid min-h-8 grid-cols-[160px_110px_minmax(0,1fr)] items-center gap-2 border-t border-line px-2.5 py-1.5 first:border-t-0 max-[780px]:grid-cols-1")
                .children(
                  h.span.key("at").class("text-soft").children(clock(epoch.createdAt)),
                  h.span.key("matched").class("text-up").children(pct(epoch.matchedCodePercent)),
                  h.span.key("label").class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-dim").children(text(epoch.label, "epoch checkpoint")),
                )
            ),
          ),
      ],
    }).key("checkpoints"),
  );
};
