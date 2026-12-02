/** One game on the games dashboard: its kind, name, harness identity, head, gate and process, refreshed every 10 seconds. */
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Schema, Stream } from "effect";
import { Button, PanelSection } from "@/components/primitives";
import { ChevronRight } from "@/icons";
import { fetchJsonEffect } from "@/lib/api";
import { GameSummary } from "@/lib/api-types";
import type { HarnessStateReadModel } from "@/pages/workspace/_lib/types";

const HarnessValue = Schema.declare(
  (value: unknown): value is HarnessStateReadModel => typeof value === "object" && value !== null,
  { identifier: "HarnessStateReadModel" },
);

const GameCardProps = Schema.Struct({ game: GameSummary });

const GameCardModel = Schema.Struct({
  /** The harness read model of the last fetch, or null when it failed. */
  harness: Schema.NullOr(HarnessValue),
  status: Schema.String,
});

export const GameCardMessage = UiSchema.TaggedEnum({
  SucceededFetchHarness: { harness: HarnessValue },
  FailedFetchHarness: { reason: Schema.String },
  Ticked: {},
  ClickedOpen: {},
});

export const GameCardEvents = UiSchema.TaggedEnum({ RequestedOpen: {} });

export class FetchHarness extends Command.Service<FetchHarness>()("dashboard/FetchHarness", {
  args: { gameId: Schema.String },
  success: GameCardMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ gameId }) =>
    fetchJsonEffect<{ harness: HarnessStateReadModel }>(`/api/harness?gameId=${encodeURIComponent(gameId)}`).pipe(
      Effect.match({
        onSuccess: (data) => GameCardMessage.SucceededFetchHarness({ harness: data.harness }),
        onFailure: (error) => GameCardMessage.FailedFetchHarness({ reason: "message" in error ? String(error.message) : String(error) }),
      }),
    )));
}

const GameCardDef = Html.component({
  name: "GameCard",
  props: GameCardProps,
  model: GameCardModel,
  message: GameCardMessage,
  events: GameCardEvents,
});

const InfoRow = <M>(h: Html.H<M>, label: string, value: string, options: { readonly title?: string | undefined; readonly tone?: string } = {}) =>
  h.div.key(label).class("grid grid-cols-[88px_minmax(0,1fr)] gap-2").children(
    h.dt.class("text-[10px] font-bold uppercase tracking-[0.1em] text-dim").children(label),
    h.dd.class(`m-0 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs ${options.tone ?? "text-soft"}`).attr("title", options.title).children(value),
  );

export const GameCardNoDeps = GameCardDef.make({
  init: ($) => $.set({ harness: null, status: "Loading state…" }).run(FetchHarness.make({ gameId: $.props.game.id })),
  update: {
    SucceededFetchHarness: ($, { harness }) => $.evolve({ harness, status: harness.execution.status }),
    FailedFetchHarness: ($, { reason }) => $.evolve({ harness: null, status: reason }),
    Ticked: ($) => $.run(FetchHarness.make({ gameId: $.props.game.id })),
    ClickedOpen: ($) => $.emit(GameCardEvents.RequestedOpen()),
  },
  subscriptions: ({ props }) => [
    Subscription.make("refresh", props.game.id, () =>
      Stream.tick("10 seconds").pipe(Stream.drop(1), Stream.map(() => GameCardMessage.Ticked()))),
  ],
  view: (h, model) => {
    const { game } = h.props;
    const { harness, status } = model;
    const gate = harness
      ? Object.entries(harness.readiness).filter(([, value]) => value !== "ready").map(([key, value]) => `${key}: ${value}`).join(", ") || "Ready"
      : status;
    return PanelSection(h, {
      children: [
        h.div.class("flex items-start justify-between gap-3").children(
          h.div.class("min-w-0").children(
            h.div.class("overflow-hidden text-ellipsis whitespace-nowrap text-[10px] font-bold uppercase tracking-[0.16em] text-dim").children(game.kind || "game"),
            h.h3.class("m-0 mt-1 overflow-hidden text-ellipsis whitespace-nowrap text-[15px] font-bold text-fg").children(game.displayName),
          ),
          h.span.class("shrink-0 text-[11px] uppercase text-dim").children(status),
        ),
        h.dl.class("m-0 mt-3 grid gap-1.5").children(
          InfoRow(h, "Harness", harness?.identity.harness_id ?? status),
          InfoRow(h, "Head", harness?.source.head?.slice(0, 8) ?? "-", { title: harness?.source.head ?? undefined }),
          InfoRow(h, "Gate", gate),
          InfoRow(h, "Process", game.processName, { tone: "text-dim" }),
        ),
        h.div.class("mt-4").children(
          Button(h, { className: "w-full", icon: ChevronRight(h, { size: 13 }), onClick: GameCardMessage.ClickedOpen(), tone: "primary", type: "button", children: "Open Game" }),
        ),
      ],
    });
  },
});

export const GameCard = GameCardNoDeps.pipe(Component.provide(FetchHarness.layer));
