import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testPageProps } from "@/components/details-rail/_lib/test-props";
import type { EvidenceReviewDecisionResult } from "@/lib/api-types";
import { LoadEvidenceReviews, ReviewsPageMessage as M, ReviewsPageNoDeps } from "./ReviewsPage.ts";

const result = {
  review: { status: "approved", symbol: "fn_8000" },
  requeue: { status: "requeued", message: "Back on the board." },
} as unknown as EvidenceReviewDecisionResult;

const queryKey = (s: { readonly subscriptions: ReadonlyArray<string> }) => s.subscriptions.find((key) => key.startsWith("reviewsQuery")) ?? "";

describe("ReviewsPage", () => {
  it.effect("story: the open reviews load for the game, and a status filter asks again", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(ReviewsPageNoDeps, testPageProps());
      s.subscription(queryKey(s), M.ChangedReviewsQuery({ gameId: "melee", usePathOverrides: false, repoRoot: "/repo", stateDir: "/state", graphDbPath: "/graph.db", status: "open" }));
      assert.strictEqual((s.pending[0]?.command.args as { status: string }).status, "open");
      s.resolve(LoadEvidenceReviews, M.FailedLoadEvidenceReviews({ error: "no state dir" }));
      assert.deepStrictEqual([s.model.loading, s.model.error], [false, "no state dir"]);
      s.send(M.ClickedStatus({ status: "all" }));
      assert.strictEqual(s.model.status, "all");
      assert.isTrue(queryKey(s).endsWith('"all"'));
    }));

  it.effect("story: a decision shows its outcome and reloads the list; Dismiss clears it", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(ReviewsPageNoDeps, testPageProps());
      s.send(M.DecidedReview({ result })).expectExact(LoadEvidenceReviews);
      assert.deepStrictEqual(s.model.notice, { tone: "border-up/40 bg-up/5 text-up", text: "Approved fn_8000. Back on the board." });
      s.resolve(LoadEvidenceReviews, M.SucceededLoadEvidenceReviews({ reviews: [] }));
      s.send(M.ClickedDismiss());
      assert.strictEqual(s.model.notice, null);
    }));
});
