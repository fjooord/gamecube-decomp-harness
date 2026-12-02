/** The Settings section: the game, its paths and their health, and the validation and PR defaults. */
import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { CheckboxField, Field, InfoRows, List, PageHeader, PanelSection, PanelTitle, SelectField } from "@/components/primitives";
import { asObject } from "@/lib/format";
import { processName } from "@/pages/workspace/_lib/model";
import { WorkspacePageEvents, WorkspacePageProps, workspaceRoute } from "@/pages/workspace/_lib/page";

const SettingsPageMessage = UiSchema.TaggedEnum({
  ChangedGame: { gameId: Schema.String },
  ToggledCustomPaths: { checked: Schema.Boolean },
  ChangedRepoRoot: { value: Schema.String },
  ChangedStateDir: { value: Schema.String },
  ChangedGraphDb: { value: Schema.String },
  ClickedStandardsLink: {},
});

const SettingsPageDef = Html.component({
  name: "SettingsPage",
  props: WorkspacePageProps,
  model: Schema.Null,
  message: SettingsPageMessage,
  events: WorkspacePageEvents,
});

export const SettingsPage = SettingsPageDef.make({
  init: () => null,
  update: {
    ChangedGame: ($, { gameId }) => {
      const { config, form } = $.props;
      const game = (config?.availableGames ?? []).find((item) => item.id === gameId);
      return $.emit(WorkspacePageEvents.RequestedForm({
        patch: {
          gameId,
          usePathOverrides: false,
          repoRoot: game?.repoRoot ?? form.repoRoot,
          stateDir: game?.stateDir ?? form.stateDir,
          graphDbPath: game?.graphDbPath ?? form.graphDbPath,
          processName: game?.processName ?? form.processName,
        },
      }));
    },
    ToggledCustomPaths: ($, { checked }) => $.emit(WorkspacePageEvents.RequestedForm({ patch: { usePathOverrides: checked } })),
    ChangedRepoRoot: ($, { value }) => $.emit(WorkspacePageEvents.RequestedForm({ patch: { repoRoot: value } })),
    ChangedStateDir: ($, { value }) => $.emit(WorkspacePageEvents.RequestedForm({ patch: { stateDir: value } })),
    ChangedGraphDb: ($, { value }) => $.emit(WorkspacePageEvents.RequestedForm({ patch: { graphDbPath: value } })),
    ClickedStandardsLink: ($) =>
      $.emit(WorkspacePageEvents.RequestedNavigate({ route: { kind: "workspace", section: "standards", ...gameOf($.props.route) } })),
  },
  view: (h) => {
    const { config, form, view } = h.props;
    const games = config?.availableGames ?? [];
    const defaults = asObject(config?.gameDefaults);
    const validation = asObject(defaults.validation);
    const pr = asObject(defaults.pr);
    return h.div.class("contents").children(
      PageHeader(h, { kicker: view.game?.displayName ?? "No game selected", title: "Settings" }),
      h.div.class("@container grid min-h-0 flex-1 content-start gap-4 overflow-auto p-4").children(
        h.div.class("grid grid-cols-1 gap-4 @[760px]:grid-cols-[minmax(320px,0.75fr)_minmax(0,1fr)]").children(
          PanelSection(h, {
            children: [
              PanelTitle(h, { children: "Game Selection" }),
              SelectField(h, {
                label: "Game",
                onChange: (gameId) => SettingsPageMessage.ChangedGame({ gameId }),
                options: games.length ? games.map((game) => game.id) : [form.gameId || ""],
                value: form.gameId,
              }),
              CheckboxField(h, { checked: form.usePathOverrides, label: "Use custom paths", onChange: (checked) => SettingsPageMessage.ToggledCustomPaths({ checked }) }),
              Field(h, { disabled: !form.usePathOverrides, label: "Repo root", onInput: (value) => SettingsPageMessage.ChangedRepoRoot({ value }), value: form.repoRoot }),
              Field(h, { disabled: !form.usePathOverrides, label: "State dir", onInput: (value) => SettingsPageMessage.ChangedStateDir({ value }), value: form.stateDir }),
              Field(h, { disabled: !form.usePathOverrides, label: "Graph DB", onInput: (value) => SettingsPageMessage.ChangedGraphDb({ value }), value: form.graphDbPath }),
              h.p.class("mb-0 mt-2 text-xs text-dim").children(
                "Standards and durable game knowledge live in the ",
                h.button.class("text-accent underline-offset-2 hover:underline").on("click", SettingsPageMessage.ClickedStandardsLink()).attr("type", "button").children("Standards"),
                " page, not here.",
              ),
            ],
          }),
          PanelSection(h, {
            children: [
              PanelTitle(h, { children: "Path Health" }),
              InfoRows(h, {
                rows: [
                  ["Repo", form.repoRoot || view.game?.repoRoot || "-", view.game?.repoRootExists === false ? "text-down" : "text-soft"],
                  ["State", form.stateDir || view.game?.stateDir || "-", view.game?.stateDirExists === false ? "text-down" : "text-soft"],
                  ["Graph", form.graphDbPath || view.game?.graphDbPath || "-", view.game?.graphDbExists === false ? "text-down" : "text-soft"],
                  ["Process", processName(form.processName || view.game?.processName)],
                  ["Base ref", view.game?.baseRef ?? "-"],
                ],
              }),
            ],
          }),
        ),
        h.div.class("grid grid-cols-1 gap-4 @[760px]:grid-cols-2").children(
          PanelSection(h, {
            children: [
              PanelTitle(h, { children: "Validation Defaults" }),
              List(h, { values: Object.entries(validation).map(([key, value]) => `${key}: ${String(value)}`), empty: "No validation defaults configured." }),
            ],
          }),
          PanelSection(h, {
            children: [
              PanelTitle(h, { children: "PR Defaults" }),
              List(h, { values: Object.entries(pr).map(([key, value]) => `${key}: ${String(value)}`), empty: "No PR defaults configured." }),
            ],
          }),
        ),
      ),
    );
  },
});

const gameOf = (route: WorkspacePageProps["route"]) => {
  const gameId = workspaceRoute(route).gameId;
  return gameId === undefined ? {} : { gameId };
};
