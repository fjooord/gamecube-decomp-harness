import { Html } from "@effect/ui/html";
import { HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import type { Dashboard } from "@/lib/format";
import { harnessStateReadModel } from "@/pages/workspace/_lib/model";
import { HarnessTimeline } from "./timeline";

const state = harnessStateReadModel({
  harnessState: {
    game_id: "melee",
    timeline: [{
      identity: { game_id: "melee", harness_id: "harness-1", event_id: "sync-event", order: 12, occurred_at: "2026-09-11T18:00:00Z", command_id: "sync-command" },
      kind: "sync_completed",
      outcome: "no_source_change",
      syncId: "sync-1",
      source: { prior_head: "head-B", resulting_head: "head-B" },
      evidence: { freshness: "missing", score: null },
    }],
  },
} as unknown as Dashboard);

const TimelineHost = Html.component({ name: "TimelineHost", model: Schema.Null, message: Schema.Never }).make({
  init: () => null,
  update: {},
  view: (h) => HarnessTimeline(h, { entries: state?.timeline ?? [] }),
});

describe("Harness boundary evidence", () => {
  it("keeps no-change Sync and missing evidence as distinct facts", () => {
    assert.isNull(state?.timeline?.[0]?.evidence.score);
    assert.strictEqual(state?.timeline?.[0]?.syncId, "sync-1");
  });

  it.effect("scene: shows the outcome, the missing freshness and the heads, never a 0% score", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(TimelineHost, {});
      s.expect(Locator.text("sync completed · no source change")).toExist()
        .expect(Locator.text("missing", { exact: true })).toExist()
        .expect(Locator.text("head-B → head-B")).toExist()
        .expect(Locator.text("0%")).toBeAbsent();
    }));
});
