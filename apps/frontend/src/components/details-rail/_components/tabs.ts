/**
 * The rail's two tab strips: the workflow tabs (Sync, Run, PR) and the
 * Config/Actions subtabs of Sync and Run. Arrow keys, Home and End move
 * between the tabs of a strip; the caller selects the tab and focuses it
 * through `tabRef`.
 */
import { Html } from "@effect/ui/html";
import type { WorkflowTab } from "@/routing";
import { DETAILS_WORKFLOW_SUBTABS, type SubTab, type SubTabbedWorkflow } from "../_lib/workflow-subtabs";
import { DETAILS_WORKFLOW_TABS } from "../_lib/workflow-tabs";

/** The tab a key moves to from `index`, or undefined for any other key. */
const tabForKey = <T>(tabs: ReadonlyArray<{ readonly id: T }>, index: number, key: string): T | undefined => {
  const next = key === "ArrowRight"
    ? (index + 1) % tabs.length
    : key === "ArrowLeft"
    ? (index - 1 + tabs.length) % tabs.length
    : key === "Home"
    ? 0
    : key === "End"
    ? tabs.length - 1
    : undefined;
  return next === undefined ? undefined : tabs[next]?.id;
};

/** One ref per tab button, so a key press can focus the tab it moved to. */
export const workflowTabRefs = {
  sync: Html.ref("WorkflowTabSync", "button"),
  run: Html.ref("WorkflowTabRun", "button"),
  pr: Html.ref("WorkflowTabPr", "button"),
} as const;

export const subTabRefs = {
  sync: { config: Html.ref("SyncSubTabConfig", "button"), actions: Html.ref("SyncSubTabActions", "button") },
  run: { config: Html.ref("RunSubTabConfig", "button"), actions: Html.ref("RunSubTabActions", "button") },
} as const;

export const WorkflowTabs = <M>(h: Html.H<M>, { activeTab, onKey, onSelect }: {
  readonly activeTab: WorkflowTab | null;
  readonly onKey: (tab: WorkflowTab) => M;
  readonly onSelect: (tab: WorkflowTab) => M;
}) =>
  h.nav.attr("aria-label", "Harness workflow").class("grid grid-cols-3 gap-1.5 border-b border-line2 bg-panel p-2").attr("role", "tablist").children(
    DETAILS_WORKFLOW_TABS.map((item, index) => {
      const active = item.id === activeTab;
      return h.button
        .key(item.id)
        .ref(workflowTabRefs[item.id])
        .attr("aria-selected", active ? "true" : "false")
        .attr("aria-controls", `details-workflow-panel-${item.id}`)
        .class(`flex min-h-12 min-w-0 items-center justify-center border bg-card px-1.5 py-2 text-[10px] font-bold uppercase tracking-[0.08em] ${
          active ? "border-up/70 text-fg" : "border-line bg-card text-dim hover:border-line2 hover:text-soft"
        }`)
        .id(`details-workflow-tab-${item.id}`)
        .on("keydown", ({ key }) => {
          const next = tabForKey(DETAILS_WORKFLOW_TABS, index, key);
          return next === undefined ? undefined : onKey(next);
        }, { preventDefault: true })
        .on("click", onSelect(item.id))
        .attr("role", "tab")
        .attr("tabindex", active || (!activeTab && index === 0) ? "0" : "-1")
        .attr("type", "button")
        .children(h.span.children(item.label));
    }),
  );

export const SubtabStrip = <M>(h: Html.H<M>, { activeSubTab, onKey, onSelect, workflow }: {
  readonly activeSubTab: SubTab;
  readonly onKey: (subTab: SubTab) => M;
  readonly onSelect: (subTab: SubTab) => M;
  readonly workflow: SubTabbedWorkflow;
}) =>
  h.nav.attr("aria-label", `${workflow} details`).class("grid grid-cols-2 gap-1 border-b border-line2 bg-panel p-1.5").attr("role", "tablist").children(
    DETAILS_WORKFLOW_SUBTABS.map((item, index) => {
      const active = item.id === activeSubTab;
      return h.button
        .key(item.id)
        .ref(subTabRefs[workflow][item.id])
        .attr("aria-controls", `details-${workflow}-subpanel-${item.id}`)
        .attr("aria-selected", active ? "true" : "false")
        .class(`border px-1.5 py-1 text-[9px] font-bold uppercase tracking-[0.08em] ${
          active ? "border-line2 bg-raised text-fg" : "border-line bg-card text-dim hover:border-line2 hover:text-soft"
        }`)
        .id(`details-${workflow}-subtab-${item.id}`)
        .on("click", onSelect(item.id))
        .on("keydown", ({ key }) => {
          const next = tabForKey(DETAILS_WORKFLOW_SUBTABS, index, key);
          return next === undefined ? undefined : onKey(next);
        }, { preventDefault: true })
        .attr("role", "tab")
        .attr("tabindex", active ? "0" : "-1")
        .attr("type", "button")
        .children(item.label);
    }),
  );
