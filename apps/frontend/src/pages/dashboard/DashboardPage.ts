/** The games dashboard: one card per configured game, a refresh, and the add-game hint. */
import type { Html } from "@effect/ui/html";
import { Button, PageHeader } from "@/components/primitives";
import { Plus, RefreshCw } from "@/icons";
import type { Dashboard, GameSummary, UiConfig } from "@/lib/format";
import { GameCard } from "./GameCard";

export interface DashboardPageOptions<M> {
  readonly busy: boolean;
  readonly config: UiConfig | null;
  readonly dashboard: Dashboard | null;
  readonly errorMessage: string;
  readonly onRefresh: M;
  readonly onDismissError: M;
  readonly onOpenGame: (gameId: string) => M;
}

const AddGameCard = <M>(h: Html.H<M>) =>
  h.button
    .key("add-game")
    .class("flex min-h-[180px] flex-col items-center justify-center gap-3 border border-dashed border-line2 bg-card p-4 text-center text-dim hover:border-faint hover:text-soft")
    .attr("title", "Multiple-game descriptors are not editable from the UI yet.")
    .attr("type", "button")
    .children(
      Plus(h, { size: 20 }),
      h.span.class("text-xs font-bold uppercase tracking-[0.12em]").children("Add Game"),
      h.span.class("max-w-[16rem] text-[11px] leading-snug text-faint").children(
        "Register a game descriptor under ",
        h.code.children("games/"),
        " to add it here. The dashboard lists every configured game automatically.",
      ),
    );

export const DashboardPage = <M>(h: Html.H<M>, options: DashboardPageOptions<M>) => {
  const games: Array<GameSummary> = [...(options.config?.availableGames ?? [])];
  // Fall back to the payload game if no games are registered.
  const fallback = options.dashboard?.game;
  if (games.length === 0 && fallback) games.push(fallback);
  return h.section.class("flex min-w-0 flex-col overflow-hidden bg-panel").children(
    options.errorMessage
      ? h.div.class("flex w-full shrink-0 items-start gap-2.5 border-b border-down/40 bg-down/10 px-3 py-1.5 text-xs text-down").children(
        h.span.class("min-w-0 flex-1 whitespace-normal break-words").children(options.errorMessage),
        h.button.class("shrink-0 text-down/80 hover:text-down").on("click", options.onDismissError).attr("type", "button").children("dismiss"),
      )
      : null,
    PageHeader(h, { kicker: "Decomp Orchestrator", title: "Games" }),
    h.div.class("mx-auto grid w-full max-w-4xl gap-4 p-4 min-h-0 flex-1 overflow-auto").children(
      h.div.class("flex flex-wrap items-center justify-between gap-3").children(
        h.p.class("m-0 text-sm text-soft").children("Open a game to reach its workspace: overview, harness, standards, and settings."),
        Button(h, { icon: RefreshCw(h, { size: 14 }), disabled: options.busy, onClick: options.onRefresh, type: "button", children: "Refresh" }),
      ),
      h.div.class("grid gap-4").children(
        games.map((game) =>
          GameCard(h, { key: game.id, props: { game }, onEmit: { RequestedOpen: () => options.onOpenGame(game.id) } })),
        AddGameCard(h),
      ),
    ),
  );
};
