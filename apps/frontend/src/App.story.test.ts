import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { JournalState } from "@/components/app/journal";
import { testForm } from "@/components/details-rail/_lib/test-props";
import type { UiConfig } from "@/lib/api-types";
import { DEFAULT_GRAIN_SETTINGS } from "@/lib/styleSettings";
import { Component } from "@effect/ui";
import { AppMessage, AppNoDeps, LoadConfig, PushRoute, PreloadOverviewPage, SaveRunSettings } from "./App";

const props = {
  initialRoute: { kind: "dashboard" as const },
  initialForm: { ...testForm, gameId: "" },
  initialGrainSettings: DEFAULT_GRAIN_SETTINGS,
  initialSidebarCollapsed: false,
  initialDetailsCollapsed: true,
  initialDetailsWidth: 600,
};

const config = {
  defaultRepoRoot: "/games/melee/workspace/checkout",
  defaultStateDir: "/games/melee/runtime/state",
  defaultGraphDbPath: "/games/melee/knowledge/graph/graph.sqlite",
  defaultGameId: "melee",
  selectedGame: null,
  availableGames: [],
  gameDefaults: { processName: "melee-live", dashboard: { goalValue: 72 } },
  dashboardStreamIntervalMs: 2500,
  hotReload: false,
  port: 8787,
} as unknown as UiConfig;

describe("App", () => {
  it.effect("drops the closed journal trace before the next poll, including on back navigation", () =>
    Effect.gen(function*() {
      const trace = { kind: "workspace", section: "harness", harnessDetail: { kind: "attempt", id: "one" } } as const;
      const run = { kind: "workspace", section: "harness" } as const;
      const s = yield* Story.make(AppNoDeps, { ...props, initialRoute: trace, journalRange: "day" });
      const journal = Schema.decodeUnknownSync(JournalState)({
        key: "job=one", range: "day", offline: true,
        snapshot: { rows: [], builds: [], events: [{ seq: 1, at: 10, kind: "message", data: "trace" }] },
      });
      s.send(AppMessage.ReceivedJournal({ journal }));
      assert.strictEqual(s.model.journal?.snapshot?.events.length, 1);
      s.send(AppMessage.RequestedNavigate({ route: run }));
      s.resolve(PushRoute, Component.noop);
      assert.deepStrictEqual(s.model.journal, { key: "", range: "day", offline: false, snapshot: null });
      s.send(AppMessage.ChangedLocation({ route: trace }));
      s.send(AppMessage.ReceivedJournal({ journal }));
      s.send(AppMessage.ChangedLocation({ route: run }));
      s.send(AppMessage.ReceivedJournal({ journal }));
      assert.strictEqual(s.model.journal?.snapshot, null);
    }));

  it.effect("story: loads the config into the run form, opens the default game without a reload, and asks before it opens a draft PR", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(AppNoDeps, props);
      s.resolve(PreloadOverviewPage, Component.noop);
      s.expectExact(LoadConfig);
      s.resolve(LoadConfig, AppMessage.LoadedConfig({ config })).resolve(SaveRunSettings, Component.noop);
      assert.strictEqual(s.model.form.gameId, "melee");
      assert.strictEqual(s.model.form.goalValue, 72);
      assert.strictEqual(s.model.form.repoRoot, "/games/melee/workspace/checkout");

      s.send(AppMessage.RequestedOpenGame({ gameId: "melee" }));
      assert.deepStrictEqual(s.model.route, { kind: "workspace", section: "overview", gameId: "melee" });
      // The config in hand is already the default game's: no reload, no "Loading" paint.
      assert.strictEqual(s.model.config, config);
      s.resolve(PushRoute, Component.noop);

      s.send(AppMessage.RequestedAction({ action: "openPr", payload: { prBranch: "decomp/ft" } }));
      assert.strictEqual(s.model.pendingConfirm?.confirm?.confirmLabel, "Open draft PR");
      s.send(AppMessage.PressedEscape());
      assert.strictEqual(s.model.pendingConfirm, null);
      assert.strictEqual(s.model.action, null);
    }));
});
