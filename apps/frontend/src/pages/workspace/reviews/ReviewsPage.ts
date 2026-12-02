/**
 * The Reviews section: the steering gate's evidence-review requests for this
 * game, filtered by status, each with its decision form while open. A
 * decision shows its outcome and reloads the list.
 */
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Layer, Schema, Stream } from "effect";
import { Button, EmptyState, PageHeader } from "@/components/primitives";
import { RefreshCw } from "@/icons";
import { dashboardParams, fetchJsonEffect, type ApiError } from "@/lib/api";
import { EvidenceReviewStatusFilter, type EvidenceReview, type EvidenceReviewDecisionResult, type EvidenceReviewsPayload } from "@/lib/api-types";
import type { Rejected } from "@/lib/run";
import { WorkspacePageEvents, WorkspacePageProps } from "@/pages/workspace/_lib/page";
import { DecisionResultValue } from "./_components/DecisionForm";
import { ReviewCard } from "./_components/ReviewCard";
import { STATUS_FILTERS } from "./_lib/model";

const ReviewList = Schema.declare((value: unknown): value is ReadonlyArray<EvidenceReview> => Array.isArray(value), { identifier: "EvidenceReviews" });

const Notice = Schema.Struct({ tone: Schema.String, text: Schema.String });
type Notice = typeof Notice.Type;

function noticeFor(result: EvidenceReviewDecisionResult): Notice {
  const verb = result.review.status === "approved" ? "Approved" : "Rejected";
  const tone = result.requeue.status === "deferred" ? "border-warn/40 bg-warn/5 text-warn" : "border-up/40 bg-up/5 text-up";
  return { tone, text: `${verb} ${result.review.symbol}. ${result.requeue.message}` };
}

const ReviewsQuery = {
  gameId: Schema.String,
  usePathOverrides: Schema.Boolean,
  repoRoot: Schema.String,
  stateDir: Schema.String,
  graphDbPath: Schema.String,
  status: EvidenceReviewStatusFilter,
};

export const ReviewsPageModel = Schema.Struct({
  status: EvidenceReviewStatusFilter,
  notice: Schema.NullOr(Notice),
  loading: Schema.Boolean,
  reviews: ReviewList,
  error: Schema.String,
});
type ReviewsPageModel = typeof ReviewsPageModel.Type;

export const ReviewsPageMessage = UiSchema.TaggedEnum({
  ChangedReviewsQuery: ReviewsQuery,
  SucceededLoadEvidenceReviews: { reviews: ReviewList },
  FailedLoadEvidenceReviews: { error: Schema.String },
  ClickedRefresh: {},
  ClickedStatus: { status: EvidenceReviewStatusFilter },
  ClickedDismiss: {},
  DecidedReview: { result: DecisionResultValue },
});

const failureText = (error: ApiError | Rejected): string =>
  error._tag === "ApiError" ? error.message : error.cause instanceof Error ? error.cause.message : String(error.cause);

/** A later load replaces an earlier one still in flight, so the list is always the last asked for. */
export class LoadEvidenceReviews extends Command.Service<LoadEvidenceReviews>()("reviews/LoadEvidenceReviews", {
  args: ReviewsQuery,
  success: ReviewsPageMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ status, ...form }) => {
      const params = dashboardParams(form);
      params.set("status", status);
      return fetchJsonEffect<EvidenceReviewsPayload>(`/api/evidence-reviews?${params}`).pipe(
        Effect.match({
          onSuccess: (payload) => ReviewsPageMessage.SucceededLoadEvidenceReviews({ reviews: payload.reviews }),
          onFailure: (error) => ReviewsPageMessage.FailedLoadEvidenceReviews({ error: failureText(error) }),
        }),
      );
    };
  }));
}

const ReviewsPageDef = Html.component({
  name: "ReviewsPage",
  props: WorkspacePageProps,
  model: ReviewsPageModel,
  message: ReviewsPageMessage,
  events: WorkspacePageEvents,
});

const M = ReviewsPageMessage;

const loadFor = ($: { readonly props: WorkspacePageProps; readonly model: ReviewsPageModel }) => {
  const { form } = $.props;
  return LoadEvidenceReviews.make({
    gameId: form.gameId,
    usePathOverrides: form.usePathOverrides,
    repoRoot: form.repoRoot,
    stateDir: form.stateDir,
    graphDbPath: form.graphDbPath,
    status: $.model.status,
  });
};

export const ReviewsPageNoDeps = ReviewsPageDef.make({
  init: () => ({ status: "open" as const, notice: null, loading: true, reviews: [], error: "" }),
  update: {
    ChangedReviewsQuery: ($, { _tag, ...query }) => $.evolve({ loading: true, error: "" }).run(LoadEvidenceReviews.make(query)),
    SucceededLoadEvidenceReviews: ($, { reviews }) => $.evolve({ loading: false, reviews, error: "" }),
    FailedLoadEvidenceReviews: ($, { error }) => $.evolve({ loading: false, reviews: [], error }),
    ClickedRefresh: ($) => $.evolve({ loading: true, error: "" }).run(loadFor($)),
    DecidedReview: ($, { result }) => $.evolve({ loading: true, error: "", notice: noticeFor(result) }).run(loadFor($)),
    ClickedStatus: ($, { status }) => $.evolve({ status }),
    ClickedDismiss: ($) => $.evolve({ notice: null }),
  },
  // The list follows the game's paths and the status filter: a change reloads it.
  subscriptions: ($) => {
    const { form } = $.props;
    return [
      Subscription.make(
        "reviewsQuery",
        [form.gameId, form.usePathOverrides, form.repoRoot, form.stateDir, form.graphDbPath, $.model.status],
        ([gameId, usePathOverrides, repoRoot, stateDir, graphDbPath, status]) =>
          Stream.make(M.ChangedReviewsQuery({ gameId, usePathOverrides, repoRoot, stateDir, graphDbPath, status })),
      ),
    ];
  },
  view: (h, model) => {
    const { form, view } = h.props;
    const status = model.status;
    return h.div.class("contents").children(
      PageHeader(h, {
        kicker: view.game?.displayName ?? "No game selected",
        right: Button(h, {
          children: "Refresh",
          disabled: model.loading,
          icon: RefreshCw(h, { size: 14 }),
          onClick: M.ClickedRefresh(),
          title: "Reload evidence-review requests",
          type: "button",
        }),
        title: "Reviews",
      }),
      h.div.class("@container grid min-h-0 flex-1 content-start gap-4 overflow-auto p-4").children(
        h.nav.attr("aria-label", "Review status").class("flex flex-wrap gap-2").children(
          STATUS_FILTERS.map((item) =>
            Button(h, {
              children: item.label,
              onClick: M.ClickedStatus({ status: item.value }),
              tone: status === item.value ? "primary" : undefined,
              type: "button",
            }).key(item.value)
          ),
        ),
        h.p.class("m-0 text-xs text-dim").children(
          "The steering gate sends behaviour-identical constructs it cannot verify here. Approving writes a site-bound approval and puts the target back on the board; it accepts nothing by itself. Every decision needs a note.",
        ),
        model.notice
          ? h.div.key("notice").class(`flex items-start gap-3 border px-2.5 py-1.5 text-xs ${model.notice.tone}`).attr("role", "status").children(
            h.span.class("min-w-0 flex-1").children(model.notice.text),
            h.button.class("shrink-0 text-dim hover:text-fg").on("click", M.ClickedDismiss()).attr("type", "button").children("Dismiss"),
          )
          : null,
        model.error ? h.div.key("error").class("border border-down/40 bg-down/5 px-2.5 py-1.5 text-xs text-down").attr("role", "alert").children(model.error) : null,
        model.loading && !model.reviews.length ? EmptyState(h, { children: "Loading evidence-review requests." }).key("loading") : null,
        !model.loading && !model.error && !model.reviews.length
          ? EmptyState(h, { children: status === "all" ? "No evidence-review requests for this game." : `No ${status} evidence-review requests.` }).key("empty")
          : null,
        model.reviews.map((review) =>
          h.div.key(review.id).class("contents").children(
            ReviewCard(h, { form, onDecided: (result) => M.DecidedReview({ result }), review }),
          )
        ),
      ),
    );
  },
});

export const ReviewsPage = ReviewsPageNoDeps.pipe(Component.provide(Layer.mergeAll(LoadEvidenceReviews.layer)));
