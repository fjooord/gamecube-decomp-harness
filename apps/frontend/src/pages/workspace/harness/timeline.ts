import type { Html } from "@effect/ui/html";
import { EmptyState, InfoRows, PanelSection, PanelTitle } from "@/components/primitives";
import { clock, text } from "@/lib/format";
import { prettyStatus } from "@/pages/workspace/_lib/model";
import type { HarnessBoundaryReadModel } from "@/pages/workspace/_lib/types";

/** The epoch and Sync boundaries, newest first, with their evidence and recovery records. */
export const HarnessTimeline = <M>(h: Html.H<M>, { entries }: { readonly entries: ReadonlyArray<HarnessBoundaryReadModel> }) =>
  PanelSection(h, {
    children: [
      PanelTitle(h, { children: "Epoch and Sync Boundaries" }).key("title"),
      entries.length === 0
        ? EmptyState(h, { children: "No harness boundaries recorded." }).key("empty")
        : h.ol.key("list").class("m-0 grid list-none gap-3 p-0").children(
          [...entries].sort((a, b) => b.identity.order - a.identity.order).map((entry) =>
            h.li.key(entry.identity.event_id).class("border border-line bg-card p-3").children(
              h.div.key("head").class("flex flex-wrap items-center justify-between gap-2").children(
                h.strong.key("kind").class("text-sm text-fg").children(`${prettyStatus(entry.kind)} · ${prettyStatus(entry.outcome)}`),
                h.time.key("time").class("text-xs text-dim").attr("datetime", entry.identity.occurred_at).children(clock(entry.identity.occurred_at)),
              ),
              h.div.key("rows").class("mt-2").children(
                InfoRows(h, {
                  rows: [
                    ["Boundary", entry.identity.event_id],
                    ["Epoch / Sync", [entry.epochId, entry.syncId].filter(Boolean).join(" / ") || "None"],
                    ["Accepted heads", `${text(entry.source.prior_head, "unknown")} → ${text(entry.source.resulting_head, "unknown")}`],
                    ["Evidence freshness", text(entry.evidence.freshness, "Not recorded")],
                    ["Save point", text(entry.evidence.save_point_id, "Not recorded")],
                  ],
                }),
              ),
              Object.keys(entry.evidence).length
                ? h.details.key("evidence").class("mt-2 text-xs text-soft").children(
                  h.summary.key("summary").class("cursor-pointer").children("Evidence references"),
                  h.pre.key("json").class("overflow-auto whitespace-pre-wrap break-words").children(JSON.stringify(entry.evidence, null, 2)),
                )
                : null,
              entry.recovery
                ? h.details.key("recovery").class("mt-2 text-xs text-warn").attr("open", "").children(
                  h.summary.key("summary").children("Recovery"),
                  h.pre.key("json").class("overflow-auto whitespace-pre-wrap break-words").children(JSON.stringify(entry.recovery, null, 2)),
                )
                : null,
            )
          ),
        ),
    ],
  });
