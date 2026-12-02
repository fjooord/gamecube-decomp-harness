import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testForm } from "@/components/details-rail/_lib/test-props";
import type { EvidenceReview, EvidenceReviewDecisionResult } from "@/lib/api-types";
import { DecisionFormEvents, DecisionFormMessage as M, DecisionFormNoDeps, PostDecision } from "./DecisionForm.ts";

const review = { id: "r1", revision: 4, game: "melee", status: "open" } as unknown as EvidenceReview;
const result = { review: { status: "rejected", symbol: "fn" }, requeue: { status: "deferred", message: "" } } as unknown as EvidenceReviewDecisionResult;

describe("DecisionForm", () => {
  it.effect("story: no decision without a note; a decision posts the trimmed note at the review's revision", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(DecisionFormNoDeps, { form: testForm, review });
      s.send(M.ClickedApprove());
      assert.strictEqual(s.pending.length, 0);
      s.send(M.UpdatedNote({ note: "  not identical  " })).send(M.ClickedReject()).expectExact(PostDecision);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        form: testForm,
        gameId: "melee",
        id: "r1",
        revision: 4,
        decision: "rejected",
        note: "not identical",
      });
      assert.strictEqual(s.model.pending, "rejected");
      s.resolve(PostDecision, M.SucceededPostDecision({ result })).emitted(DecisionFormEvents.Decided({ result }));
      assert.deepStrictEqual(s.model, { note: "", pending: null, error: "" });
    }));

  it.effect("story: a refused decision keeps the note and shows why", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(DecisionFormNoDeps, { form: testForm, review });
      s.send(M.UpdatedNote({ note: "ok" })).send(M.ClickedApprove()).resolve(PostDecision, M.FailedPostDecision({ error: "revision changed" }));
      assert.deepStrictEqual(s.model, { note: "ok", pending: null, error: "revision changed" });
    }));
});
