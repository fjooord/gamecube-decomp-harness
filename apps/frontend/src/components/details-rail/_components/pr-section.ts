/** The rail's PR tab: the PR records counted by status, and the four most recent. */
import type { Html } from "@effect/ui/html";
import { ago, num } from "@/lib/format";
import { prettyStatus } from "@/pages/workspace/_lib/model";
import type { HarnessView } from "@/pages/workspace/_lib/types";

const startedAt = (value: string | undefined): number => {
  const time = Date.parse(value || "");
  return Number.isFinite(time) ? time : 0;
};

export const PrSection = <M>(h: Html.H<M>, { view }: { readonly view: HarnessView }) => {
  const counts = new Map<string, number>();
  for (const record of view.prRecords) {
    const status = record.status || "unknown";
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  const recentRecords = [...view.prRecords]
    .sort((left, right) => startedAt(right.prepStartedAt) - startedAt(left.prepStartedAt))
    .slice(0, 4);

  return h.div.class("grid gap-3 p-3 text-[11px]").children(
    h.div.class("grid grid-cols-2 gap-2").children(
      [...counts.entries()].map(([status, count]) =>
        h.div.key(status).class("border border-line bg-card p-2").children(
          h.div.class("font-mono text-[9px] font-bold uppercase tracking-[0.08em] text-dim").children(prettyStatus(status)),
          h.div.class("mt-1 text-sm font-semibold text-fg").children(num(count)),
        ),
      ),
      Number.isFinite(view.prSummary.upstreamOpen)
        ? h.div.key("upstream-open").class("border border-line bg-card p-2").children(
          h.div.class("font-mono text-[9px] font-bold uppercase tracking-[0.08em] text-dim").children("Upstream open"),
          h.div.class("mt-1 text-sm font-semibold text-fg").children(num(view.prSummary.upstreamOpen)),
        )
        : null,
    ),
    recentRecords.length
      ? h.div.class("grid gap-1.5").children(
        recentRecords.map((record, index) =>
          h.div.key(`${record.branch}-${record.prNumber}-${index}`).class("border border-line bg-card p-2").children(
            h.div.class("flex items-start justify-between gap-2").children(
              h.span
                .class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-medium text-soft")
                .attr("title", record.title || record.displayName || undefined)
                .children(record.title || record.displayName || record.branch),
              h.span.class("shrink-0 uppercase text-dim").children(prettyStatus(record.status || "unknown")),
            ),
            h.div.class("mt-1 text-[10px] text-dim").children(
              record.prNumber ? `PR #${record.prNumber}` : record.branch || "Local record",
              record.prepStartedAt ? ` · ${ago(record.prepStartedAt)} ago` : "",
            ),
          ),
        ),
      )
      : h.div.class("border border-line bg-card p-3 text-dim").children("No PR records yet."),
  );
};
