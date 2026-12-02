import { HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { Dashboard } from "@/lib/format";
import { OperationActivity } from "./operation-activity.ts";

const dashboard = (operation: Record<string, unknown>) => ({ process: { operation } }) as unknown as Dashboard;

describe("OperationActivity", () => {
  it.effect("scene: with no operation it says none has run", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(OperationActivity, { dashboard: null });
      s.expect(Locator.text("No sync, handoff, or QA operation has run since the UI server started.")).toExist();
    }));

  it.effect("scene: a failed operation lists its steps, its error and the next step", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(OperationActivity, {
        dashboard: dashboard({
          name: "sync",
          label: "Sync",
          status: "failed",
          startedAt: "2026-01-01T00:00:00Z",
          endedAt: "2026-01-01T00:01:05Z",
          steps: [{ name: "fetch", status: "done" }, { name: "merge", status: "failed", detail: "conflict" }],
          error: "merge conflict",
          next: "Resolve it",
        }),
      });
      s.expect(Locator.text("failed · 1m 5s")).toExist()
        .expect(Locator.text("merge conflict")).toExist()
        .expect(Locator.text("Resolve it")).toExist();
    }));
});
