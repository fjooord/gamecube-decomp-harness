/** One evidence-review request: its site and status, its patch and cited evidence, and the decision form while it is open. */
import type { Html } from "@effect/ui/html";
import { InfoRows } from "@/components/primitives";
import type { EvidenceReview, EvidenceReviewDecisionResult, FormState } from "@/lib/api-types";
import { calleeLabel, shortRev, siteLabel, statusTone } from "../_lib/model";
import { DecisionForm } from "./DecisionForm";

const PRE_CLASS = "m-0 max-h-72 overflow-auto whitespace-pre border-t border-line p-2 font-mono text-[11px] leading-4 text-soft";
const SUMMARY_CLASS = "cursor-pointer px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-[0.1em] text-dim";

export const ReviewCard = <M>(h: Html.H<M>, { form, onDecided, review }: {
  readonly form: FormState;
  readonly onDecided: (result: EvidenceReviewDecisionResult) => M;
  readonly review: EvidenceReview;
}) => {
  const rows: Array<[string, string, string?]> = [
    ["Site", siteLabel(review)],
    ["Base rev", shortRev(review.base_rev)],
    ...(review.trusted_base_rev && review.claim_base_rev
      ? [["Covers bases", `claim ${shortRev(review.claim_base_rev)}, trusted ${shortRev(review.trusted_base_rev)}`] as [string, string]]
      : []),
    ["Callee", calleeLabel(review)],
    ["Occurrences", String(review.occurrences)],
    ["Updated", review.updated_at],
  ];
  if (review.status !== "open") {
    rows.push(["Decided", `${review.decided_by || "unknown"} at ${review.decided_at || "-"}`]);
    rows.push(["Note", review.note || "-", "text-fg"]);
  }

  return h.section.class("border border-line bg-panel p-4 grid gap-3").children(
      h.div.class("flex min-w-0 items-start gap-3").children(
        h.div.class("min-w-0 flex-1").children(
          h.div.class("overflow-hidden text-ellipsis whitespace-nowrap text-[11px] text-dim").attr("title", review.unit).children(review.unit),
          h.div.class("mt-0.5 overflow-hidden text-ellipsis whitespace-nowrap font-mono text-[13px] text-fg").attr("title", review.symbol).children(review.symbol),
        ),
        h.span.class(`status-tag shrink-0 ${statusTone(review.status)}`).children(h.span.class("lamp"), review.status),
      ),
      InfoRows(h, { rows }),
      h.details.class("border border-line bg-card").attr("open", "").children(
        h.summary.class(SUMMARY_CLASS).children("Patch"),
        h.pre.class(PRE_CLASS).children(review.patch || "(empty patch)"),
      ),
      h.details.class("border border-line bg-card").children(
        h.summary.class(SUMMARY_CLASS).children("Cited evidence"),
        h.pre.class(PRE_CLASS).children(JSON.stringify(review.evidence, null, 2)),
      ),
      review.status === "open" || review.status === "approving"
        ? DecisionForm(h, { props: { form, review }, onEmit: { Decided: ({ result }) => onDecided(result) } })
        : null,
  );
};
