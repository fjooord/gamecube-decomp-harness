/**
 * The rail's always-visible header panel: what is running right now, the
 * managed process behind it, and the only universal controls (stop, refresh).
 * Starting things belongs to each workflow's Actions subtab. The rail
 * re-renders it each second while the process runs, for the elapsed time.
 */
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { Button, EmptyState, InfoRows, Pill } from "@/components/primitives";
import { RUN_CONTROL_ACTIONS } from "@/components/app/_lib/projectedRunControls";
import { Archive, RefreshCw } from "@/icons";
import { asArray, asObject, clock, numberValue, text, type Dashboard, type JsonObject } from "@/lib/format";
import { processView } from "@/lib/processView";
import type { DashboardAction, HarnessView } from "@/pages/workspace/_lib/types";
import { formatElapsed } from "../_lib/time";
import { StateSection } from "./state-section";

// Keyed by the current scheduler condition. Setup-only subphases stay outside
// the babysit/prepare flow; the generic phase/subphase fallback below covers
// anything unlisted. Sync workflow statuses do not flow through this field,
// so they get no entries here.
const subphaseSentences: Record<string, string> = {
  baseline: "We are building the baseline right now.",
  candidate_list: "We are building the candidate list right now.",
  checkpoint: "We are writing a checkpoint right now.",
  epoch_build: "We are building the epoch right now.",
  final_build: "We are running the final build right now.",
  graph_rebuild: "We are rebuilding graph context right now.",
  intake: "We are processing intake right now.",
  publish: "We are publishing PRs right now.",
  qa: "We are running QA right now.",
  qa_fixes: "We are resolving QA fixes right now.",
  review: "We are reviewing PR feedback right now.",
  split: "We are planning PR slices right now.",
  workers: "Workers are running right now.",
};

function prettyLabel(value: unknown, fallback = "-"): string {
  const raw = text(value, fallback);
  return raw ? raw.replace(/[_-]+/g, " ") : fallback;
}

function recordValue(record: JsonObject, camelKey: string, snakeKey: string = camelKey): unknown {
  return record[camelKey] ?? record[snakeKey];
}

function commandLine(record: JsonObject): string {
  return asArray(record.command).map((item) => String(item)).filter(Boolean).join(" ");
}

function processName(dashboard: Dashboard | null): string {
  return text(asObject(dashboard?.game).processName, "melee-live");
}

/** Whether the managed process runs: the rail ticks the elapsed time while it does. */
export const nowPanelRunning = (dashboard: Dashboard | null): boolean => processView(dashboard, processName(dashboard)).running;

/**
 * One sentence naming the single thing that is running right now. Only one
 * operation runs at a time (a sync, a run's workers, or a PR operation), so
 * this is the rail's source of truth for "what is happening".
 */
function nowSentence(dashboard: Dashboard | null, view: HarnessView, running: boolean): string {
  const sync = view.harnessState?.sync;
  const syncStatus = text(sync?.status);
  if (sync && syncStatus && !["published", "cancelled"].includes(syncStatus)) {
    return `Sync is ${syncStatus.replace(/_/g, " ")} right now.`;
  }
  const proc = asObject(dashboard?.process);
  const operation = asObject(proc.operation);
  if (text(operation.status) === "running") return `${text(operation.label, "Operation")} is running right now.`;
  const phase = view.harnessState?.state?.execution.workflow || "";
  const subphase = view.harnessState?.run?.scheduler_condition || "";
  const sentence = subphaseSentences[subphase];
  if (running && sentence) return sentence;
  if (running && phase) {
    const phaseLabel = prettyLabel(phase, "process");
    const subphaseLabel = subphase ? ` / ${prettyLabel(subphase)}` : "";
    return `The ${phaseLabel}${subphaseLabel} process is running right now.`;
  }
  const state = text(proc.state, "idle");
  if (state === "stopping") return "The managed process is stopping right now.";
  if (running) return "The managed process is running right now.";
  return "Idle. Nothing is running right now.";
}

const ProcessRecord = <M>(h: Html.H<M>, { current, record }: { readonly current: boolean; readonly record: JsonObject }) => {
  const state = text(record.viewState, text(record.state, record.alive === true ? "running" : "saved"));
  const pid = recordValue(record, "pid");
  const startedAt = recordValue(record, "startedAt", "started_at");
  return h.article.class(`border ${current ? "border-line2 bg-raised" : "border-line bg-card"} p-2`).children(
    h.div.class("flex items-start justify-between gap-2").children(
      h.div.class("min-w-0").children(
        h.div
          .class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs font-semibold text-fg")
          .attr("title", text(record.name, "-"))
          .children(text(record.name, "-")),
        h.div
          .class("mt-0.5 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[11px] text-dim")
          .attr("title", text(record.path))
          .children(pid ? `pid ${String(pid)}` : "no pid", startedAt ? ` / ${clock(startedAt)}` : ""),
      ),
      Pill(h, { state }),
    ),
  );
};

const Disclosure = <M, C extends View.Children<M>>(h: Html.H<M>, { children, label }: { readonly children: C; readonly label: string }) =>
  h.details.class("group border border-line bg-card").children(
    h.summary.class("cursor-pointer select-none list-none px-2 py-1.5 text-[10px] font-bold uppercase tracking-[0.1em] text-dim hover:text-soft").children(label),
    h.div.class("border-t border-line").children(children),
  );

export const NowPanel = <M>(h: Html.H<M>, { busy, dashboard, onAction, view }: {
  readonly busy: boolean;
  readonly dashboard: Dashboard | null;
  readonly onAction: (action: DashboardAction) => M;
  readonly view: HarnessView;
}) => {
  const selectedName = processName(dashboard);
  const procView = processView(dashboard, selectedName);
  const proc = procView.display;
  const running = procView.running;
  const startedAt = recordValue(proc, "startedAt", "started_at");
  const endedAt = recordValue(proc, "endedAt", "ended_at");
  const elapsed = startedAt ? formatElapsed(startedAt, running ? undefined : endedAt) : "";
  const command = commandLine(proc) || commandLine(procView.proc);
  const status = asObject(dashboard?.status);
  const checkpoint = asObject(dashboard?.checkpointProgress);
  const activeClaims = numberValue(status.activeClaims, 0);
  const saved = procView.saved.slice(0, 5);
  const pid = recordValue(proc, "pid");
  const syncActive = Boolean(view.harnessState?.sync && !["published", "cancelled"].includes(text(view.harnessState.sync.status)));
  const anythingRunning = running || syncActive;

  return h.section.class("grid gap-2 border-b border-line2 bg-panel p-3").children(
    h.div.class("flex items-start justify-between gap-2").children(
      h.div.class("min-w-0").children(
        h.div.class("text-[10px] font-bold uppercase tracking-[0.1em] text-dim").children("Now"),
        h.p.class("mb-0 mt-1 text-sm font-semibold leading-5 text-fg").children(nowSentence(dashboard, view, running)),
        h.div.class("mt-1 text-[11px] text-dim").children(
          running
            ? `${selectedName}${pid ? ` · pid ${String(pid)}` : ""}${elapsed ? ` · ${elapsed}` : ""}`
            : anythingRunning
            ? "Runs inside the server process."
            : "Start a sync or run from its tab below.",
        ),
      ),
      Pill(h, { state: syncActive && !running ? "running" : procView.pillState }),
    ),
    h.div.class("grid grid-cols-2 gap-1.5").children(
      Button(h, {
        children: "Stop",
        disabled: busy || !running,
        icon: Archive(h, { size: 13 }),
        onClick: onAction(RUN_CONTROL_ACTIONS.hardStop),
        title: running ? "Stop workers gracefully, then cancel any still running after 30 seconds." : "No process is running.",
        tone: "warning",
        type: "button",
      }),
      Button(h, { children: "Refresh", disabled: busy, icon: RefreshCw(h, { size: 13 }), onClick: onAction("refresh"), type: "button" }),
    ),
    Disclosure(h, { label: "State", children: [StateSection(h, { view })] }),
    Disclosure(h, {
      label: "Process",
      children: [h.div.class("grid gap-2 p-2").children(
        InfoRows(h, {
          rows: [
            ["Name", text(recordValue(proc, "name"), selectedName)],
            ["PID", pid ? String(pid) : "-"],
            ["State", prettyLabel(procView.pillState)],
            ["Elapsed", elapsed || "-"],
            ["Harness", view.harnessState?.state?.identity.harness_id || "Not initialized"],
            ["Claims", String(activeClaims)],
            ["Checkpoint", checkpoint.building === true ? "building" : text(checkpoint.status, text(checkpoint.nextCheckpoint, "-"))],
          ],
        }),
        command
          ? h.div.class("border border-line bg-inset p-2").children(
            h.div.class("mb-1 text-[10px] font-bold uppercase tracking-[0.1em] text-dim").children("Command"),
            h.pre.class("m-0 max-h-40 overflow-auto whitespace-pre-wrap break-words text-[11px] leading-4 text-soft").children(command),
          )
          : null,
        h.div.class("grid gap-1.5").children(
          h.div.class("text-[10px] font-bold uppercase tracking-[0.1em] text-dim").children("Saved Processes"),
          saved.length > 0
            ? saved.map((record) =>
              ProcessRecord(h, {
                current: text(record.name) === text(recordValue(proc, "name")) && recordValue(record, "pid") === pid,
                record,
              }).key(`${text(record.name)}-${String(recordValue(record, "pid") ?? "")}-${text(record.path)}`)
            )
            : EmptyState(h, { className: "p-3 text-xs", children: "No saved process records" }),
        ),
      )],
    }),
  );
};
