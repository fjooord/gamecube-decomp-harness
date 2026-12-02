import type { Html } from "@effect/ui/html";
import { Button, EmptyState, PanelSection } from "@/components/primitives";
import { ExternalLink } from "@/icons";
import { num } from "@/lib/format";
import { prettyStatus } from "@/pages/workspace/_lib/model";
import type { HarnessView, PrFlowRecord } from "@/pages/workspace/_lib/types";

function isInReview(record: PrFlowRecord): boolean {
  return record.status === "open" || record.status === "changes_requested" || Boolean(record.reviewSubState);
}

function reviewStatus(record: PrFlowRecord): { label: string; tone: string } {
  if (record.reviewSubState === "changes_requested") return { label: "changes requested", tone: "text-down" };
  if (record.reviewSubState === "new_comments") return { label: "new comments", tone: "text-warn" };
  if (record.reviewSubState === "fixing") return { label: "fixing", tone: "text-warn" };
  return { label: "awaiting", tone: "text-dim" };
}

/** The PR slices in review, with the Ack and Fixing controls (React: onSetReviewState(branch, subState)). */
export const ReviewSubPage = <M>(h: Html.H<M>, { busy, onSetReviewState, view }: {
  readonly busy: boolean;
  readonly onSetReviewState: (branch: string, subState: string) => M;
  readonly view: HarnessView;
}) => {
  const inReview = view.prRecords.filter(isInReview);
  if (inReview.length === 0) return EmptyState(h, { children: "No PR slices are in review. Drafts awaiting upstream feedback appear here." });
  return h.div.class("grid gap-3").children(
    inReview.map((record) => {
      const sub = reviewStatus(record);
      return PanelSection(h, {
        children: h.div.class("flex flex-wrap items-center justify-between gap-2").children(
          h.div.key("info").class("min-w-0").children(
            h.div.key("name").class("overflow-hidden text-ellipsis whitespace-nowrap text-sm text-fg").attr("title", record.title || record.displayName).children(record.displayName),
            h.div.key("status").class("mt-1 text-xs text-dim").children(
              h.span.class(sub.tone).children(sub.label || prettyStatus(record.status)),
              (Number.isFinite(record.prNumber) ? ` / #${record.prNumber}` : "") +
                (record.comments > 0 ? ` / ${num(record.comments)} comment${record.comments === 1 ? "" : "s"}` : ""),
            ),
          ),
          h.div.key("actions").class("flex flex-wrap gap-2").children(
            record.reviewSubState === "new_comments" || record.reviewSubState === "changes_requested"
              ? Button(h, { disabled: busy, onClick: onSetReviewState(record.branch, "awaiting"), title: "Mark these comments as seen.", type: "button", children: "Ack" }).key("ack")
              : null,
            record.reviewSubState !== "fixing"
              ? Button(h, { disabled: busy, onClick: onSetReviewState(record.branch, "fixing"), title: "Mark that you are addressing the review feedback.", type: "button", children: "Fixing" }).key("fixing")
              : Button(h, { disabled: busy, onClick: onSetReviewState(record.branch, "awaiting"), title: "Clear the fixing flag.", type: "button", children: "Clear Fixing" }).key("clear"),
            record.url
              ? h.a.key("link").class("pr-card-link").attr("href", record.url).attr("rel", "noreferrer").attr("target", "_blank").attr("title", "Open on GitHub").children(
                "View PR ",
                ExternalLink(h, { size: 11 }),
              )
              : null,
          ),
        ),
      }).key(`${record.source}-${record.branch}`);
    }),
  );
};
