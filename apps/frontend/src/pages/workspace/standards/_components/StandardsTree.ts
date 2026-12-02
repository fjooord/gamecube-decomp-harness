/** The standards grouped by family, each family collapsible, with New to draft a record. */
import type { Html } from "@effect/ui/html";
import { Button } from "@/components/primitives";
import { ChevronDown, ChevronRight, Plus } from "@/icons";
import { num, type StandardRecord } from "@/lib/format";
import { familyLabel, prettySlug, type StandardsFamilyGroup } from "./shared/standards-model";

export const StandardsTree = <M>(h: Html.H<M>, options: {
  readonly collapsedFamilies: ReadonlyArray<string>;
  readonly groups: ReadonlyArray<StandardsFamilyGroup>;
  readonly onNewRecord: M;
  readonly onSelectRecord: (id: string) => M;
  readonly onToggleFamily: (family: string) => M;
  readonly records: ReadonlyArray<StandardRecord>;
  readonly selectedId: string;
  readonly sourcePath?: string | undefined;
}) => {
  const { groups, records, selectedId } = options;
  return h.aside.class("flex min-h-0 flex-col bg-inset").children(
    h.div.class("flex shrink-0 items-center justify-between gap-2 border-b border-line px-3 py-2").children(
      h.span.class("text-[10px] font-bold uppercase tracking-[0.12em] text-dim").attr("title", options.sourcePath).children(
        "Standards",
        h.span.class("ml-1 text-faint tabular-nums").children(num(records.length)),
      ),
      Button(h, { children: "New", icon: Plus(h, { size: 13 }), onClick: options.onNewRecord, title: "Draft a new standard record.", type: "button" }),
    ),
    h.div.class("min-h-0 flex-1 overflow-y-auto p-2").children(
      groups.length === 0
        ? h.div.class("px-3 py-3 text-xs text-dim").children("No standards found.")
        : groups.map((group, index) => {
          const collapsed = options.collapsedFamilies.includes(group.family);
          return h.div
            .key(group.family)
            .class(`overflow-hidden border border-line2 bg-card shadow-[0_1px_0_rgba(255,255,255,0.03)] ${index === 0 ? "" : "mt-2"}`)
            .children(
              h.button
                .class(`flex w-full items-center gap-1.5 border-l-2 border-l-transparent bg-raised px-2.5 py-2 text-left hover:bg-card ${collapsed || group.items.length === 0 ? "" : "border-b border-line"}`)
                .on("click", options.onToggleFamily(group.family))
                .attr("type", "button")
                .children(
                  collapsed ? ChevronRight(h, { className: "shrink-0 text-dim", size: 12 }) : ChevronDown(h, { className: "shrink-0 text-dim", size: 12 }),
                  h.span
                    .class("min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[10px] font-bold uppercase tracking-[0.12em] text-soft")
                    .attr("title", group.family)
                    .children(familyLabel(group.family === "unassigned" ? undefined : group.family)),
                  h.span.class("shrink-0 text-[10px] tabular-nums text-faint").children(num(group.items.length)),
                ),
              !collapsed && group.items.length > 0
                ? group.items.map((record, itemIndex) => {
                  const isLast = itemIndex === group.items.length - 1;
                  const selected = selectedId === record.id;
                  return h.button
                    .key(record.id)
                    .class(`flex w-full items-center border-l-2 py-1.5 pl-[30px] pr-2 text-left hover:bg-raised/80 ${selected ? "border-l-accent bg-panel" : "border-l-transparent bg-inset/60"} ${isLast ? "" : "border-b border-line"}`)
                    .on("click", options.onSelectRecord(record.id))
                    .attr("type", "button")
                    .children(
                      h.span
                        .class(`min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[13px] ${selected ? "font-bold text-fg" : "text-soft"}`)
                        .attr("title", record.title || prettySlug(record.id))
                        .children(prettySlug(record.id)),
                      h.span.class("ml-2 shrink-0 border border-line px-1 text-[10px] font-bold tabular-nums text-faint").attr("title", "Code examples").children(num(record.exampleCount ?? 0)),
                    );
                })
                : null,
            );
        }),
    ),
  );
};
