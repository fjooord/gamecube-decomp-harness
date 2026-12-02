/**
 * The Agents section: the kernel's agent catalog, with each agent's prompt
 * rendered for the selected game, and the prompt style sidebar. The worker
 * sample previews one target (`?target=` in the URL) and, on a
 * steering-gated game, a chosen previous_attempt and compiler_delta variant.
 */
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { AgentCatalogViewer } from "@codecaine-ai/agent-kernel-viewer-ui/effect";
import { PromptStyleSidebar } from "@codecaine-ai/prompt-kit/effect";
import {
  clampPromptStyleSidebarWidth,
  PROMPT_STYLE_SIDEBAR_DEFAULT_WIDTH,
  promptStyleSettingsStore,
  promptStyleSettingsStream,
  PromptStyleSettingsSchema,
} from "@codecaine-ai/prompt-kit/ui/style";
import { Effect, Layer, Schema, Stream } from "effect";
import { RUN_MODEL_OPTIONS } from "@/components/app/_lib/runSettings";
import {
  dashboardParams,
  fetchJsonEffect,
  KernelCompilerDeltaVariant,
  KernelPreviousAttemptVariant,
  type ApiError,
  type KernelAgentsPayload,
} from "@/lib/api";
import type { Rejected } from "@/lib/run";
import { WorkspacePageEvents, WorkspacePageProps, workspaceRoute } from "@/pages/workspace/_lib/page";

// The server renders the worker sample for the selected game's stack frame
// policy and, with an active steering gate, the chosen previous_attempt variant.
type AgentsPreviewPayload = KernelAgentsPayload & {
  stackFramePolicy?: "match_frame" | "stop_at_frame";
};

const AgentsPayloadValue = Schema.declare(
  (value: unknown): value is AgentsPreviewPayload => typeof value === "object" && value !== null && Array.isArray((value as { agents?: unknown }).agents),
  { identifier: "KernelAgentsPayload" },
);

const STACK_FRAME_POLICY_LABELS = {
  match_frame: "Stack frame: match exactly",
  stop_at_frame: "Stack frame: match up to frame size",
} as const;

const PREVIOUS_ATTEMPT_OPTIONS: ReadonlyArray<{ id: KernelPreviousAttemptVariant; label: string; title: string }> = [
  { id: "rollback", label: "Rollback", title: "Worker sample: previous attempt rolled back by the steering gate" },
  { id: "unverified_match", label: "100% but unverified", title: "Worker sample: function at 100% the steering gate could not verify" },
  { id: "none", label: "None", title: "Worker sample: no previous attempt; pending evidence reviews render on their own" },
];

const COMPILER_DELTA_OPTIONS: ReadonlyArray<{ id: KernelCompilerDeltaVariant; label: string; title: string }> = [
  { id: "present", label: "Present", title: "Worker sample: steering_probe with a compiler_delta" },
  { id: "unavailable", label: "Unavailable", title: "Worker sample: steering_probe with compiler_delta marked unavailable" },
  { id: "absent", label: "Absent", title: "Worker sample: steering_probe without compiler_delta" },
];

// The previous_attempt selector styles only with design-system tokens; each
// falls back to this app's local token until the app loads the design system.
const PREVIOUS_ATTEMPT_STYLES = {
  group: [
    "flex shrink-0 overflow-hidden border",
    "rounded-[var(--ds-radius-base,var(--radius))]",
    "border-[var(--ds-color-border-default,var(--color-border))]",
    "text-[length:var(--ds-font-size-ui-2xs,var(--text-xs))]",
  ].join(" "),
  cell: [
    "border-r last:border-r-0",
    "border-[var(--ds-color-border-default,var(--color-border))]",
    "px-[var(--ds-space-2,calc(var(--spacing)*2))]",
    "py-[var(--ds-space-1,var(--spacing))]",
  ].join(" "),
  muted: "text-[var(--ds-color-text-muted,var(--color-muted-foreground))]",
  idle: [
    "text-[var(--ds-color-text-muted,var(--color-muted-foreground))]",
    "hover:text-[var(--ds-color-text-body,var(--color-foreground))]",
  ].join(" "),
  active: [
    "bg-[var(--ds-color-status-warning-soft,var(--color-status-warning-fill))]",
    "text-[var(--ds-color-status-warning-text,var(--color-status-warning))]",
  ].join(" "),
} as const;

const GROUP_ORDER = ["running", "knowledge", "pr"];
const GROUP_LABELS = { running: "Running", knowledge: "Knowledge", pr: "Pull requests" };

const AgentsPageModel = Schema.Struct({
  /** The URL's preview target has been read: the first load waits for it. */
  started: Schema.Boolean,
  payload: Schema.NullOr(AgentsPayloadValue),
  loading: Schema.Boolean,
  error: Schema.String,
  previewTarget: Schema.String,
  previewTargetDraft: Schema.String,
  previousAttempt: KernelPreviousAttemptVariant,
  compilerDelta: KernelCompilerDeltaVariant,
  styleOpen: Schema.Boolean,
  styleWidth: Schema.Number,
  /** This browser's saved prompt style, from the shared store; null until it arrives. */
  styleSettings: Schema.NullOr(PromptStyleSettingsSchema),
});

const AgentsQuery = {
  gameId: Schema.String,
  usePathOverrides: Schema.Boolean,
  repoRoot: Schema.String,
  stateDir: Schema.String,
  graphDbPath: Schema.String,
  target: Schema.String,
  previousAttempt: KernelPreviousAttemptVariant,
  compilerDelta: KernelCompilerDeltaVariant,
};

export const AgentsPageMessage = UiSchema.TaggedEnum({
  CompletedReadPreviewTarget: { target: Schema.String },
  ChangedAgentsQuery: AgentsQuery,
  SucceededLoadKernelAgents: { payload: AgentsPayloadValue },
  FailedLoadKernelAgents: { error: Schema.String },
  ChangedStyleSettings: { settings: PromptStyleSettingsSchema },
  ClickedPreviousAttempt: { variant: KernelPreviousAttemptVariant },
  ClickedCompilerDelta: { variant: KernelCompilerDeltaVariant },
  UpdatedPreviewTargetDraft: { value: Schema.String },
  SubmittedPreviewTarget: {},
  ClickedStyleToggle: {},
  RequestedSelectedNameCatalog: { name: Schema.String },
  RequestedModelCatalog: { model: Schema.String },
  RequestedSettingsStyleSidebar: { settings: PromptStyleSettingsSchema },
  RequestedResetStyleSidebar: {},
  RequestedCloseStyleSidebar: {},
  RequestedWidthStyleSidebar: { width: Schema.Number },
});

const failureText = (error: ApiError | Rejected): string =>
  error._tag === "ApiError" ? error.message : error.cause instanceof Error ? error.cause.message : String(error.cause);

/** The agents with their prompts rendered for the game, the preview target and the sample variants. */
export class LoadKernelAgents extends Command.Service<LoadKernelAgents>()("agents/LoadKernelAgents", {
  args: AgentsQuery,
  success: AgentsPageMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ compilerDelta, previousAttempt, target, ...form }) => {
      const params = dashboardParams(form);
      if (target) params.set("target", target);
      // Default (rollback) keeps the request unchanged for games without a steering gate.
      if (previousAttempt !== "rollback") params.set("previous_attempt", previousAttempt);
      // Default (present) keeps the request unchanged unless a variant is chosen.
      if (compilerDelta !== "present") params.set("compiler_delta", compilerDelta);
      return fetchJsonEffect<AgentsPreviewPayload>(`/api/kernel/agents?${params}`).pipe(
        Effect.match({
          onSuccess: (payload) => AgentsPageMessage.SucceededLoadKernelAgents({ payload }),
          onFailure: (error) => AgentsPageMessage.FailedLoadKernelAgents({ error: failureText(error) }),
        }),
      );
    };
  }));
}

/** Reads `?target=` from the page URL. */
export const ReadPreviewTarget = Command.make("ReadPreviewTarget", {}, () =>
  Effect.sync(() => {
    let target = "";
    try {
      target = new URLSearchParams(window.location.search).get("target") ?? "";
    } catch {
      target = "";
    }
    return AgentsPageMessage.CompletedReadPreviewTarget({ target });
  }));

/** Writes the preview target into the page URL. Preview selection still works if the URL cannot change. */
export const ReplacePreviewTarget = Command.make("ReplacePreviewTarget", { args: { target: Schema.String } }, ({ target }) =>
  Effect.sync(() => {
    try {
      const url = new URL(window.location.href);
      if (target) url.searchParams.set("target", target);
      else url.searchParams.delete("target");
      window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    } catch {
      // The preview still shows the target.
    }
    return Component.noop;
  }));

/** Saves a prompt style to this browser's shared store, which every prompt surface reads. */
const WriteStyleSettings = Command.make("WriteStyleSettings", { args: { settings: PromptStyleSettingsSchema } }, ({ settings }) =>
  Effect.sync(() => {
    promptStyleSettingsStore.update(settings);
    return Component.noop;
  }));

export const ResetStyleSettings = Command.make("ResetStyleSettings", {}, () =>
  Effect.sync(() => {
    promptStyleSettingsStore.reset();
    return Component.noop;
  }));

/** The TOOLS zone of each agent that renders its tools, by name, per payload. */
const toolsZones = new WeakMap<AgentsPreviewPayload, Record<string, { renderedTools: string }>>();
const toolsZoneByAgent = (payload: AgentsPreviewPayload): Record<string, { renderedTools: string }> => {
  const cached = toolsZones.get(payload);
  if (cached) return cached;
  const zones: Record<string, { renderedTools: string }> = {};
  for (const agent of payload.agents) {
    if (typeof agent.renderedTools === "string") zones[agent.name] = { renderedTools: agent.renderedTools };
  }
  toolsZones.set(payload, zones);
  return zones;
};

const VariantGroup = <M, V extends string>(h: Html.H<M>, options: {
  readonly ariaLabel: string;
  readonly title: string;
  readonly name: string;
  readonly active: V;
  readonly choices: ReadonlyArray<{ readonly id: V; readonly label: string; readonly title: string }>;
  readonly onPick: (variant: V) => M;
}) =>
  h.div.attr("aria-label", options.ariaLabel).class(PREVIOUS_ATTEMPT_STYLES.group).attr("role", "radiogroup").attr("title", options.title).children(
    h.span.class(`${PREVIOUS_ATTEMPT_STYLES.cell} ${PREVIOUS_ATTEMPT_STYLES.muted}`).children(options.name),
    options.choices.map((option) => {
      const active = options.active === option.id;
      return h.button
        .key(option.id)
        .attr("aria-checked", active ? "true" : "false")
        .class(`${PREVIOUS_ATTEMPT_STYLES.cell} ${active ? PREVIOUS_ATTEMPT_STYLES.active : PREVIOUS_ATTEMPT_STYLES.idle}`)
        .on("click", options.onPick(option.id))
        .attr("role", "radio")
        .attr("title", option.title)
        .attr("type", "button")
        .children(option.label);
    }),
  );

const AgentsPageDef = Html.component({
  name: "AgentsPage",
  props: WorkspacePageProps,
  model: AgentsPageModel,
  message: AgentsPageMessage,
  events: WorkspacePageEvents,
});

const M = AgentsPageMessage;

export const AgentsPageNoDeps = AgentsPageDef.make({
  init: ($) =>
    $.set({
      started: false,
      payload: null,
      loading: true,
      error: "",
      previewTarget: "",
      previewTargetDraft: "",
      previousAttempt: "rollback",
      compilerDelta: "present",
      styleOpen: false,
      styleWidth: PROMPT_STYLE_SIDEBAR_DEFAULT_WIDTH,
      styleSettings: null,
    }).run(ReadPreviewTarget.make({})),
  update: {
    CompletedReadPreviewTarget: ($, { target }) => $.evolve({ started: true, previewTarget: target, previewTargetDraft: target }),
    ChangedAgentsQuery: ($, { _tag, ...query }) => $.evolve({ loading: true, error: "" }).run(LoadKernelAgents.make(query)),
    SucceededLoadKernelAgents: ($, { payload }) => $.evolve({ payload, loading: false }),
    FailedLoadKernelAgents: ($, { error }) => $.evolve({ error, loading: false }),
    ChangedStyleSettings: ($, { settings }) => $.evolve({ styleSettings: settings }),
    ClickedPreviousAttempt: ($, { variant }) => $.evolve({ previousAttempt: variant }),
    ClickedCompilerDelta: ($, { variant }) => $.evolve({ compilerDelta: variant }),
    UpdatedPreviewTargetDraft: ($, { value }) => $.evolve({ previewTargetDraft: value }),
    SubmittedPreviewTarget: ($) => {
      const target = $.model.previewTargetDraft.trim();
      return $.evolve({ previewTargetDraft: target, previewTarget: target }).run(ReplacePreviewTarget.make({ target }));
    },
    ClickedStyleToggle: ($) => $.evolve({ styleOpen: (open) => !open }),
    RequestedSelectedNameCatalog: ($, { name }) => {
      const route = workspaceRoute($.props.route);
      return $.emit(WorkspacePageEvents.RequestedNavigate({
        route: { kind: "workspace", section: "agents", agent: name, ...(route.gameId === undefined ? {} : { gameId: route.gameId }) },
      })).run(ReplacePreviewTarget.make({ target: $.model.previewTarget }));
    },
    RequestedModelCatalog: ($, { model }) => $.emit(WorkspacePageEvents.RequestedForm({ patch: { model } })),
    RequestedSettingsStyleSidebar: ($, { settings }) => $.run(WriteStyleSettings.make({ settings })),
    RequestedResetStyleSidebar: ($) => $.run(ResetStyleSettings.make({})),
    RequestedCloseStyleSidebar: ($) => $.evolve({ styleOpen: false }),
    RequestedWidthStyleSidebar: ($, { width }) => $.evolve({ styleWidth: clampPromptStyleSidebarWidth(width) }),
  },
  subscriptions: ($) => {
    const { form } = $.props;
    const model = $.model;
    return [
      // The agents render for the game's paths, the preview target and the sample variants: a change reloads them.
      model.started &&
      Subscription.make(
        "agentsQuery",
        [form.gameId, form.usePathOverrides, form.repoRoot, form.stateDir, form.graphDbPath, model.previewTarget, model.previousAttempt, model.compilerDelta],
        ([gameId, usePathOverrides, repoRoot, stateDir, graphDbPath, target, previousAttempt, compilerDelta]) =>
          Stream.make(M.ChangedAgentsQuery({ gameId, usePathOverrides, repoRoot, stateDir, graphDbPath, target, previousAttempt, compilerDelta })),
      ),
      Subscription.make("styleSettings", promptStyleSettingsStream().pipe(Stream.map((settings) => M.ChangedStyleSettings({ settings })))),
    ];
  },
  view: (h, model) => {
    const { form, route } = h.props;
    const payload = model.payload;
    const agents = payload?.agents ?? [];
    const selectedAgent = agents.find((agent) => agent.name === workspaceRoute(route).agent) ?? agents[0] ?? null;
    const styleSettings = model.styleSettings;
    const chip = "shrink-0 rounded-[2px] border border-border px-2 py-1 text-xs text-muted-foreground";

    return h.div.class("kernel-reference-workspace min-h-0 flex-1 overflow-auto bg-background p-4 font-sans text-foreground").children(
      model.error
        ? h.div.key("error").class("mb-4 rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-3 text-sm text-destructive").children(model.error)
        : null,
      payload?.warnings.length
        ? h.div.key("warnings").class("mb-4 rounded-lg border border-status-warning-border bg-status-warning-fill px-3.5 py-3 text-sm text-status-warning").children(payload.warnings.join(" "))
        : null,
      h.section.key("agents").class("flex h-[calc(100vh-2rem)] min-h-[620px] min-w-[860px] flex-col overflow-hidden rounded-lg border border-border bg-card").children(
        h.header.class("shrink-0 border-b border-border px-4 py-3").children(
          h.div.class("flex items-center justify-between gap-3").children(
            h.h1.class("truncate font-display text-lg font-bold leading-tight").children("Agents"),
            h.span.class("flex-1"),
            payload?.stackFramePolicy
              ? h.span.key("policy").class(chip).attr("title", "Worker prompt variant for this game's matching.stackFramePolicy").children(STACK_FRAME_POLICY_LABELS[payload.stackFramePolicy])
              : null,
            payload?.steeringGate && payload.steeringGate !== "off"
              ? VariantGroup(h, {
                ariaLabel: "Worker previous_attempt sample",
                title: "Which previous_attempt variant the worker sample renders",
                name: "previous_attempt",
                active: payload.previousAttempt ?? model.previousAttempt,
                choices: PREVIOUS_ATTEMPT_OPTIONS,
                onPick: (variant) => M.ClickedPreviousAttempt({ variant }),
              }).key("previous-attempt")
              : null,
            payload?.steeringGate === "enforce"
              ? VariantGroup(h, {
                ariaLabel: "Worker compiler_delta sample",
                title: "Which compiler_delta variant the worker sample's steering_probe renders",
                name: "compiler_delta",
                active: payload.compilerDelta ?? model.compilerDelta,
                choices: COMPILER_DELTA_OPTIONS,
                onPick: (variant) => M.ClickedCompilerDelta({ variant }),
              }).key("compiler-delta")
              : null,
            model.loading ? h.span.key("loading").class(chip).children("Loading") : null,
          ),
        ),
        h.main.class("flex min-h-0 min-w-0 flex-1 overflow-hidden").children(
          h.div.class("relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden").children(
            selectedAgent?.warnings?.length
              ? h.div.key("agent-warnings").class("shrink-0 border-b border-status-warning-border bg-status-warning-fill px-3.5 py-2 text-xs text-status-warning").children(selectedAgent.warnings.join(" "))
              : null,
            h.form.key("preview").class("flex shrink-0 items-end gap-2 border-b border-border px-3.5 py-2").on("submit", M.SubmittedPreviewTarget()).children(
              h.label.class("min-w-0 flex-1").children(
                h.span.class("mb-1 block text-[10px] uppercase tracking-[0.08em] text-muted-foreground").children("Preview target"),
                h.input
                  .class("h-8 w-full rounded-[2px] border border-border bg-background px-2.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground focus:border-status-info-border")
                  .on("input", ({ value }) => M.UpdatedPreviewTargetDraft({ value }))
                  .attr("placeholder", "unit:symbol")
                  .attr("spellcheck", "false")
                  .value(model.previewTargetDraft),
              ),
              h.button.class("h-8 shrink-0 rounded-[2px] border border-border bg-card px-3 text-xs font-medium text-foreground hover:border-muted-foreground").attr("type", "submit").children("Apply"),
              h.p.class("max-w-72 pb-0.5 text-[11px] leading-4 text-muted-foreground").children(
                "Only affects the worker preview. Example: main/melee/mn/mnvibration:mnVibration_HandleInput",
              ),
            ),
            h.div.key("catalog").class("relative flex min-h-0 flex-1 flex-col").children(
              h.button
                .attr("type", "button")
                .attr("aria-label", "Toggle style sidebar")
                .attr("aria-pressed", model.styleOpen ? "true" : "false")
                .on("click", M.ClickedStyleToggle())
                .class(`absolute right-2 top-2 z-30 rounded-[2px] border px-2 py-0.5 font-mono text-[10px] lowercase tracking-[0.08em] transition-colors ${
                  model.styleOpen ? "border-status-info-border bg-card text-foreground" : "border-transparent bg-card/80 text-muted-foreground hover:text-foreground"
                }`)
                .children("◧ style"),
              AgentCatalogViewer(h, {
                props: {
                  agents,
                  selectedName: selectedAgent?.name ?? null,
                  groupOrder: GROUP_ORDER,
                  groupLabels: GROUP_LABELS,
                  ...(payload ? { toolsZoneByAgent: toolsZoneByAgent(payload) } : {}),
                  configZone: { model: form.model || null, modelOptions: [...RUN_MODEL_OPTIONS], canChangeModel: true },
                  useAgentDefinitions: true,
                  ...(styleSettings ? { styleSettings } : {}),
                  editable: false,
                  emptyState: model.loading ? "Loading agents" : "No agents available.",
                  className: "min-h-0 flex-1",
                },
                onEmit: {
                  RequestedSelectedName: ({ name }) => M.RequestedSelectedNameCatalog({ name }),
                  RequestedModel: ({ model }) => M.RequestedModelCatalog({ model }),
                  RequestedThinking: () => undefined,
                },
              }),
            ),
          ),
          styleSettings
            ? PromptStyleSidebar(h, {
              props: { docked: true, open: model.styleOpen, width: model.styleWidth, settings: styleSettings },
              onEmit: {
                RequestedSettings: ({ settings }) => M.RequestedSettingsStyleSidebar({ settings }),
                RequestedReset: () => M.RequestedResetStyleSidebar(),
                RequestedClose: () => M.RequestedCloseStyleSidebar(),
                RequestedWidth: ({ width }) => M.RequestedWidthStyleSidebar({ width }),
              },
            })
            : null,
        ),
      ),
    );
  },
});

export const AgentsPage = AgentsPageNoDeps.pipe(Component.provide(Layer.mergeAll(LoadKernelAgents.layer)));
