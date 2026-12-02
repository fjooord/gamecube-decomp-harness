/**
 * The decision on one open evidence review: a required note, then Approve or
 * Reject. A decision carries the review's revision, so a request changed
 * since the operator read it is refused.
 */
import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Schema } from "effect";
import { Button } from "@/components/primitives";
import { Check, X } from "@/icons";
import { evidenceReviewDecisionPayload, fetchJsonEffect, type ApiError } from "@/lib/api";
import { EvidenceReviewDecision, FormState, type EvidenceReview, type EvidenceReviewDecisionResult } from "@/lib/api-types";
import type { Rejected } from "@/lib/run";
import { decisionBody } from "../_lib/model";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** A review or a decision result from the server, kept by identity. */
const EvidenceReviewValue = Schema.declare((value: unknown): value is EvidenceReview => isRecord(value), { identifier: "EvidenceReview" });
export const DecisionResultValue = Schema.declare(
  (value: unknown): value is EvidenceReviewDecisionResult => isRecord(value) && isRecord(value.review),
  { identifier: "EvidenceReviewDecisionResult" },
);

const DecisionFormProps = Schema.Struct({ form: FormState, review: EvidenceReviewValue });

export const DecisionFormMessage = UiSchema.TaggedEnum({
  UpdatedNote: { note: Schema.String },
  ClickedApprove: {},
  ClickedReject: {},
  SucceededPostDecision: { result: DecisionResultValue },
  FailedPostDecision: { error: Schema.String },
});

export const DecisionFormEvents = UiSchema.TaggedEnum({ Decided: { result: DecisionResultValue } });

const failureText = (error: ApiError | Rejected): string =>
  error._tag === "ApiError" ? error.message : error.cause instanceof Error ? error.cause.message : String(error.cause);

export class PostDecision extends Command.Service<PostDecision>()("reviews/PostDecision", {
  args: { form: FormState, decision: EvidenceReviewDecision, gameId: Schema.String, id: Schema.String, revision: Schema.Number, note: Schema.String },
  success: DecisionFormMessage,
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ form, ...body }) =>
      fetchJsonEffect<EvidenceReviewDecisionResult>("/api/evidence-reviews/decision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(evidenceReviewDecisionPayload(form, body)),
      }).pipe(
        Effect.match({
          onSuccess: (result) => DecisionFormMessage.SucceededPostDecision({ result }),
          onFailure: (error) => DecisionFormMessage.FailedPostDecision({ error: failureText(error) }),
        }),
      );
  }));
}

const DecisionFormDef = Html.component({
  name: "DecisionForm",
  props: DecisionFormProps,
  model: Schema.Struct({ note: Schema.String, pending: Schema.NullOr(EvidenceReviewDecision), error: Schema.String }),
  message: DecisionFormMessage,
  events: DecisionFormEvents,
});

const gameIdOf = (form: FormState, review: EvidenceReview): string => form.gameId || review.game;

const decide = (decision: typeof EvidenceReviewDecision.Type) => DecisionFormDef.update(decision === "approved" ? "ClickedApprove" : "ClickedReject", ($) => {
  const { form, review } = $.props;
  const body = decisionBody(gameIdOf(form, review), review, decision, $.model.note);
  if (!body || $.model.pending) return $.model;
  return $.evolve({ pending: decision, error: "" }).run(PostDecision.make({ form, ...body }));
});

export const DecisionFormNoDeps = DecisionFormDef.make({
  init: () => ({ note: "", pending: null, error: "" }),
  update: {
    UpdatedNote: ($, { note }) => $.evolve({ note }),
    ClickedApprove: decide("approved"),
    ClickedReject: decide("rejected"),
    SucceededPostDecision: ($, { result }) => $.evolve({ note: "", pending: null }).emit(DecisionFormEvents.Decided({ result })),
    FailedPostDecision: ($, { error }) => $.evolve({ error, pending: null }),
  },
  view: (h, model) => {
    const { form, review } = h.props;
    const ready = decisionBody(gameIdOf(form, review), review, "approved", model.note) !== null;
    const pending = model.pending;
    return h.div.class("grid gap-2").children(
      h.label.class("block text-[10px] uppercase tracking-[0.08em] text-dim").children(
        h.span.children("Decision note (required)"),
        h.textarea
          .class("mt-1.5 block min-h-16 w-full resize-y border border-line bg-inset px-2 py-1.5 text-[13px] normal-case tracking-normal text-fg")
          .disabled(pending !== null)
          .on("input", ({ value }) => DecisionFormMessage.UpdatedNote({ note: value }))
          .attr("placeholder", "Why this construct is or is not behaviour-identical")
          .attr("spellcheck", "false")
          .value(model.note),
      ),
      h.div.class("flex flex-wrap items-center gap-2").children(
        Button(h, {
          children: pending === "approved" ? "Approving" : "Approve",
          disabled: !ready || pending !== null,
          icon: Check(h, { size: 14 }),
          onClick: DecisionFormMessage.ClickedApprove(),
          title: "Write a site-bound approval and put the target back on the board",
          tone: "primary",
          type: "button",
        }),
        Button(h, {
          children: pending === "rejected" ? "Rejecting" : "Reject",
          disabled: !ready || pending !== null,
          icon: X(h, { size: 14 }),
          onClick: DecisionFormMessage.ClickedReject(),
          title: "Reject this construct; the gate keeps refusing it",
          tone: "danger",
          type: "button",
        }),
        !ready && pending === null ? h.span.class("text-xs text-dim").children("A note is required to decide.") : null,
      ),
      model.error ? h.div.class("border border-down/40 bg-down/5 px-2.5 py-1.5 text-xs text-down").attr("role", "alert").children(model.error) : null,
    );
  },
});

export const DecisionForm = DecisionFormNoDeps.pipe(Component.provide(PostDecision.layer));
