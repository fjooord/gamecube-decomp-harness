import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { Dashboard } from "@/lib/format";
import { WorkTables, WorkTablesEvents } from "./WorkTables";

const dashboard = {
  epochTargets: [{ epochTargetId: "t1", symbol: "ftDemo_Unmatched", sourcePath: "src/melee/ft/chara/ftDemo.c", fuzzy: 82.5, epochStatus: "active", epochTargetStatus: "admitted", targetStatus: "admitted" }],
  activeFiles: [{ claimId: "c1", symbol: "lbColl_Run", workerStateId: "ws-1", claimedAt: "2026-12-02T10:00:00Z" }],
} as unknown as Dashboard;

describe("WorkTables", () => {
  it.effect("scene: the three tables with their tabs and empty rows", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(WorkTables, { dashboard: null, workMode: "active" });
      s.expect(HtmlLocator.role("heading", { name: "Confirmed (0)" })).toExist()
        .expect(HtmlLocator.role("heading", { name: "Tentative (0)" })).toExist()
        .expect(HtmlLocator.role("heading", { name: "Current Epoch" })).toExist()
        .expect(HtmlLocator.role("tablist", { name: "Confirmed result groups" })).toExist()
        .expect(HtmlLocator.role("tab", { name: "Breakages (0)" })).toExist()
        .expect(HtmlLocator.role("tab", { name: "Active (0)" })).toHaveAttribute("aria-selected", "true")
        .expect(Locator.text("No confirmed matches against upstream yet", { exact: true })).toExist()
        .expect(Locator.text("No tentative wins yet this epoch", { exact: true })).toExist()
        .expect(Locator.text("No active claims right now", { exact: true })).toExist()
        .expect(HtmlLocator.role("button", { name: "Prev" })).toHaveCount(3);
    }));

  it.effect("scene: a result group tab selects its group; the work tab asks for the mode", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(WorkTables, { dashboard, workMode: "active" });
      s.click(HtmlLocator.role("tab", { name: "Breakages (0)" }))
        .expect(HtmlLocator.role("tab", { name: "Breakages (0)" })).toHaveAttribute("aria-selected", "true")
        .expect(Locator.text("No confirmed breakages against upstream yet", { exact: true })).toExist()
        .click(HtmlLocator.role("tab", { name: "Queue (1)" }))
        .emitted(WorkTablesEvents.RequestedWorkMode({ mode: "epoch" }));
    }));

  it.effect("scene: the queue rows, and an active row opens its agent", () =>
    Effect.gen(function*() {
      const queue = yield* HtmlScene.make(WorkTables, { dashboard, workMode: "epoch" });
      queue.expect(Locator.text("82.500%", { exact: true })).toExist()
        .expect(Locator.text("admitted", { exact: true })).toExist();
      const active = yield* HtmlScene.make(WorkTables, { dashboard, workMode: "active" });
      active.click(HtmlLocator.role("button", { name: "Open agent trace for lbColl_Run" }))
        .emitted(WorkTablesEvents.SelectedAgent({ workerStateId: "ws-1" }));
    }));
});
