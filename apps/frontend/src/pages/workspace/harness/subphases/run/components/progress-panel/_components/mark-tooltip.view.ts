// generated from src/pages/workspace/harness/subphases/run/components/progress-panel/_components/mark-tooltip.tsx@8ee437328df729f575659ee0768f0f2a5f7ffb73e25eb6c83bd6e57e6a4b64b5
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { delta, pct, whole } from "@/lib/format"
import { strictNumber, tapeClass } from "../_lib/numbers"
import type { ChartMark } from "../_lib/types"

// A React child as an Effect UI child: a number is text, a boolean renders nothing, and nested lists are flattened.
type ViewFlat<T> = T extends ReadonlyArray<infer U> ? ViewFlat<U> : T
type ViewChild<T> = T extends number ? string : T extends boolean ? undefined : T extends ReadonlyArray<infer U> ? Array<ViewFlat<ViewChild<U>>> : T
const viewChild = <T>(value: T): ViewChild<T> =>
  (Array.isArray(value)
    ? value.flat(Infinity).map(viewChild)
    : typeof value === "number"
    ? String(value)
    : typeof value === "boolean"
    ? undefined
    : value) as ViewChild<T>

// A React attribute value: null, undefined and booleans leave the attribute out.
const viewAttr = (value: unknown): string | undefined =>
  value === null || value === undefined || typeof value === "boolean" ? undefined : String(value)

// React's style rule: a number gets px, except on a unitless property, and an empty value is left out.
const unitless = new Set(["animationIterationCount","aspectRatio","borderImageOutset","borderImageSlice","borderImageWidth","boxFlex","boxFlexGroup","boxOrdinalGroup","columnCount","columns","flex","flexGrow","flexPositive","flexShrink","flexNegative","flexOrder","gridArea","gridRow","gridRowEnd","gridRowSpan","gridRowStart","gridColumn","gridColumnEnd","gridColumnSpan","gridColumnStart","fontWeight","lineClamp","lineHeight","opacity","order","orphans","scale","tabSize","widows","zIndex","zoom","fillOpacity","floodOpacity","stopOpacity","strokeDasharray","strokeDashoffset","strokeMiterlimit","strokeOpacity","strokeWidth"])
const viewStyle = (style: object | null | undefined): Html.Style => {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(style ?? {})) {
    if (value === null || value === undefined || typeof value === "boolean" || value === "") continue
    out[name] = typeof value === "number" && value !== 0 && !unitless.has(name) && !name.startsWith("--")
      ? `${value}px`
      : String(value).trim()
  }
  return out as Html.Style
}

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

export const MarkTooltip = <M>(h: Html.H<M>, { mark }: { mark: ChartMark }) => {
  const showRight = mark.x < TOOLTIP_SIDE_BREAKPOINT;
  const units = strictNumber(mark.measures.complete_units);
  const unmatchedTargets = strictNumber(mark.measures.unmatched_targets ?? mark.measures.unmatchedTargets);
  return (
    h.div.class("pointer-events-none absolute z-10 w-[210px] border border-line2 bg-raised px-2.5 py-2 shadow-[0_4px_16px_rgba(0,0,0,0.45)]").style(viewStyle({
        left: `${mark.x}%`,
        top: "50%",
        transform: showRight ? `translate(${TOOLTIP_DOT_GAP_PX}px, -50%)` : `translate(calc(-100% - ${TOOLTIP_DOT_GAP_PX}px), -50%)`,
      })).children(h.div.class("flex items-baseline justify-between gap-2").children(h.span.class("text-[10px] uppercase tracking-[0.1em] text-dim").children(viewChild(mark.heading)), h.span.class("text-[10px] text-dim").children(viewChild(mark.when))), h.div.class("mt-0.5 text-sm").children(h.strong.class("text-fg").children(viewChild(pct(mark.matched))), viewChild(Number.isFinite(mark.diff) ? h.span.class(`ml-1.5 text-xs ${tapeClass(mark.diff, 0.00001)}`).children(viewChild(delta(mark.diff))) : null), h.span.class("ml-1.5 text-[10px] text-dim").children("matched code")), h.div.class("mt-1.5 grid gap-0.5 border-t border-line pt-1.5 text-[11px]").children(viewChild(measureRowSpecs.map((spec) => {
          const value = strictNumber(mark.measures[spec.key]);
          if (!Number.isFinite(value)) return null;
          return (
            h.div.class("flex items-baseline justify-between gap-2").key(String(spec.key)).children(h.span.class("text-dim").children(viewChild(spec.label)), h.span.class("text-soft").children(viewChild(pct(value))))
          );
        })), viewChild(Number.isFinite(units) ? (
          h.div.class("flex items-baseline justify-between gap-2").children(h.span.class("text-dim").children("Complete units"), h.span.class("text-soft").children(viewChild(whole(mark.measures.complete_units)), " / ", viewChild(whole(mark.measures.total_units))))
        ) : null), viewChild(Number.isFinite(unmatchedTargets) ? (
          h.div.class("flex items-baseline justify-between gap-2").children(h.span.class("text-dim").children("Unmatched"), h.span.class(viewAttr(unmatchedTargets > 0 ? "text-warn" : "text-up")).children(viewChild(countLabel(unmatchedTargets, "target"))))
        ) : null), viewChild(mark.regressed > 0 ? (
          h.div.class("flex items-baseline justify-between gap-2").children(h.span.class("text-dim").children("Regressions"), h.span.class("text-down").children(viewChild(mark.regressed), " fn · ", viewChild(mark.requeued), " readmitted"))
        ) : null)))
  );
}
