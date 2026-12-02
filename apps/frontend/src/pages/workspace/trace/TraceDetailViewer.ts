/** One kernel trace in the kernel trace viewer: its spans and the usage of its runs. */
import type { Html } from "@effect/ui/html";
import { buildTraceSpans, type KernelTraceSessionDetail } from "@codecaine-ai/agent-kernel-viewer-core";
import { KernelTraceViewer } from "@codecaine-ai/agent-kernel-viewer-shell/effect";

function rootedContainers(detail: KernelTraceSessionDetail) {
  const containers = detail.containers ?? (detail.container ? [detail.container] : []);
  const rootId = detail.container?.id;
  if (!rootId) return containers;
  return containers.map((container) => (
    container.id === rootId && container.parentContainerId
      ? { ...container, parentContainerId: null }
      : container
  ));
}

interface TraceView {
  readonly spans: ReturnType<typeof buildTraceSpans>;
  readonly usageContext: { readonly runs: KernelTraceSessionDetail["agent_runs"]; readonly container: KernelTraceSessionDetail["container"] | null };
}

/** The spans and usage of each detail, by identity, so a re-render keeps them (React memoized them). */
const traceViews = new WeakMap<KernelTraceSessionDetail, TraceView>();

const traceViewOf = (detail: KernelTraceSessionDetail): TraceView => {
  const cached = traceViews.get(detail);
  if (cached) return cached;
  const view: TraceView = {
    spans: buildTraceSpans(
      detail.events,
      detail.pi_sessions,
      detail.agent_runs,
      // A container trace keeps its database parent even though that parent
      // is outside the returned subtree. Root it for the viewer so the
      // selected agent does not disappear from the rendered forest.
      rootedContainers(detail),
    ),
    usageContext: { runs: detail.agent_runs, container: detail.container ?? null },
  };
  traceViews.set(detail, view);
  return view;
};

export const TraceDetailViewer = <M>(h: Html.H<M>, { detail, initialTraceLevel = 2 }: {
  readonly detail: KernelTraceSessionDetail;
  readonly initialTraceLevel?: number | undefined;
}) => {
  const { spans, usageContext } = traceViewOf(detail);
  return h.div.class("kernel-reference-workspace h-full min-h-0 bg-background font-sans text-foreground").children(
    KernelTraceViewer(h, {
      props: { className: "flex h-full min-h-0 flex-col", initialTraceLevel, spans, usageContext },
    }),
  );
};
