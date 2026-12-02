import type { Html } from "@effect/ui/html";
import { delta, pct, whole } from "@/lib/format";
import { strictNumber, tapeClass } from "../_lib/numbers";
import type { ChartMark } from "../_lib/types";

const measureRowSpecs = [
  { key: "complete_code_percent", label: "Complete code" },
  { key: "matched_functions_percent", label: "Matched funcs" },
  { key: "unverified_code_percent", label: "100% but unverified" },
  { key: "fuzzy_match_percent", label: "Fuzzy match" },
];

const TOOLTIP_SIDE_BREAKPOINT = 75;
const TOOLTIP_DOT_GAP_PX = 14;

function countLabel(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
}

const MeasureRow = <M>(h: Html.H<M>, key: string, label: string, value: string, tone: string) =>
  h.div.key(key).class("flex items-baseline justify-between gap-2").children(
    h.span.key("label").class("text-dim").children(label),
    h.span.key("value").class(tone).children(value),
  );

/** The hovered chart mark's numbers, beside its dot. */
export const MarkTooltip = <M>(h: Html.H<M>, { mark }: { readonly mark: ChartMark }) => {
  const showRight = mark.x < TOOLTIP_SIDE_BREAKPOINT;
  const units = strictNumber(mark.measures.complete_units);
  const unmatchedTargets = strictNumber(mark.measures.unmatched_targets ?? mark.measures.unmatchedTargets);
  return h.div
    .class("pointer-events-none absolute z-10 w-[210px] border border-line2 bg-raised px-2.5 py-2 shadow-[0_4px_16px_rgba(0,0,0,0.45)]")
    .style({
      left: `${mark.x}%`,
      top: "50%",
      transform: showRight ? `translate(${TOOLTIP_DOT_GAP_PX}px, -50%)` : `translate(calc(-100% - ${TOOLTIP_DOT_GAP_PX}px), -50%)`,
    })
    .children(
      h.div.key("head").class("flex items-baseline justify-between gap-2").children(
        h.span.key("heading").class("text-[10px] uppercase tracking-[0.1em] text-dim").children(mark.heading),
        h.span.key("when").class("text-[10px] text-dim").children(mark.when),
      ),
      h.div.key("matched").class("mt-0.5 text-sm").children(
        h.strong.key("value").class("text-fg").children(pct(mark.matched)),
        Number.isFinite(mark.diff) ? h.span.key("diff").class(`ml-1.5 text-xs ${tapeClass(mark.diff, 0.00001)}`).children(delta(mark.diff)) : null,
        h.span.key("label").class("ml-1.5 text-[10px] text-dim").children("matched code"),
      ),
      h.div.key("measures").class("mt-1.5 grid gap-0.5 border-t border-line pt-1.5 text-[11px]").children(
        measureRowSpecs.map((spec) => {
          const value = strictNumber(mark.measures[spec.key]);
          return Number.isFinite(value) ? MeasureRow(h, spec.key, spec.label, pct(value), "text-soft") : null;
        }),
        Number.isFinite(units)
          ? MeasureRow(h, "units", "Complete units", `${whole(mark.measures.complete_units)} / ${whole(mark.measures.total_units)}`, "text-soft")
          : null,
        Number.isFinite(unmatchedTargets)
          ? MeasureRow(h, "unmatched", "Unmatched", countLabel(unmatchedTargets, "target"), unmatchedTargets > 0 ? "text-warn" : "text-up")
          : null,
        mark.regressed > 0 ? MeasureRow(h, "regressions", "Regressions", `${mark.regressed} fn · ${mark.requeued} readmitted`, "text-down") : null,
      ),
    );
};
