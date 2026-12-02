import { describe, expect, it } from "@effect/vitest";
import type { Dashboard, FormState } from "@/lib/format";
import { planAction } from "./actionPlan";

const form: FormState = {
  gameId: "melee", usePathOverrides: false, repoRoot: "/r", stateDir: "/s", graphDbPath: "/g", processName: "melee-live",
  maxWorkers: 1, agentTimeoutSeconds: 60, goalValue: 100, provider: "p", model: "m", sandboxProfile: "2-core", thinkingLevel: "medium",
  syncIngestConcurrency: 1, syncProvider: "p", syncModel: "m", syncThinking: "low",
};
const dashboard = { status: { run: { id: "run-1" } } } as unknown as Dashboard;

describe("planAction", () => {
  it("refreshes without a request or a confirmation", () => {
    const plan = planAction("refresh", undefined, dashboard, form);
    expect(plan.step).toEqual({ _tag: "Refresh" });
    expect(plan.confirm).toBeNull();
  });

  it("sends Sync Git and Index PRs as a sync start, with the form fields and the run id but no custom paths", () => {
    for (const action of ["syncGit", "indexPrs"] as const) {
      const plan = planAction(action, undefined, dashboard, form);
      expect(plan.step._tag).toBe("Post");
      if (plan.step._tag !== "Post") continue;
      expect(plan.step.post.url).toBe("/api/sync/start");
      expect(plan.step.post.body).toMatchObject({ gameId: "melee", runId: "run-1" });
      expect(plan.step.post.body).not.toHaveProperty("repoRoot");
      expect(plan.openLogs).toBe(true);
    }
  });

  it("refuses a harness command before the initial sync made a harness state", () => {
    expect(planAction("harnessPause", undefined, dashboard, form).step).toEqual({
      _tag: "Refuse",
      reason: "Run Initial Sync before requesting work.",
    });
  });

  it("asks before it opens a draft PR, and sends the series branch", () => {
    const plan = planAction("openPr", { prBranch: "decomp/ft" }, dashboard, form);
    expect(plan.confirm).toMatchObject({ confirmLabel: "Open draft PR", tone: "primary" });
    expect(plan.confirm?.message).toContain('"decomp/ft"');
    expect(plan.step._tag === "Post" && plan.step.post).toMatchObject({ url: "/api/prs/open", body: { prBranch: "decomp/ft" } });
  });

  it("limits a batch to three series and clears the run details on a cancel", () => {
    const batch = planAction("prepareLocalBatch", undefined, dashboard, form);
    expect(batch.step._tag === "Post" && batch.step.post.body.batchLimit).toBe(3);
    const cancel = planAction("runCancel", undefined, dashboard, form);
    expect(cancel.clearRunDetails).toBe(true);
    expect(cancel.step._tag === "Post" && cancel.step.post.url).toBe("/api/run/cancel");
    expect(cancel.openLogs).toBe(false);
  });
});
