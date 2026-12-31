/**
 * The harness score history: the score line over epochs or builds, a dot
 * per mark, and the hovered mark's tooltip. A component: it owns the hover.
 */
import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { DashboardValue } from "@/domain/values";
import { chartModel } from "../_lib/chart-model";
import { engineChartModel, EngineSeries } from "../_lib/engine-series";
import type { ChartMark } from "../_lib/types";
import { MarkTooltip } from "./mark-tooltip";

const TimelineChartProps = Schema.Struct({ dashboard: Schema.NullOr(DashboardValue), engine: Schema.optionalKey(EngineSeries) });
type TimelineChartProps = typeof TimelineChartProps.Type;

const TimelineChartModel = Schema.Struct({ hovered: Schema.NullOr(Schema.Number) });
type TimelineChartModel = typeof TimelineChartModel.Type;

export const TimelineChartMessage = UiSchema.TaggedEnum({
  EnteredMark: { index: Schema.Number },
  LeftMark: { index: Schema.Number },
});
export type TimelineChartMessage = typeof TimelineChartMessage.Type;

const TimelineChartDef = Html.component({
  name: "TimelineChart",
  props: TimelineChartProps,
  model: TimelineChartModel,
  message: TimelineChartMessage,
});

// One chart per page, so a fixed id is unique (React: useId).
const AREA_GRADIENT_ID = "harness-timeline-area";

function markerClass(mark: ChartMark): string {
  if (mark.kind === "baseline") return "rounded-full border border-ink bg-fg";
  if (mark.kind === "epoch_finish" || mark.kind === "build") return "rounded-full border border-ink bg-up";
  if (mark.kind === "pr_sync") return "border border-up bg-card";
  return "rotate-45 border border-soft bg-card";
}

function markLabelTransform(mark: ChartMark): string {
  if (mark.x < 8) return "translateX(0)";
  if (mark.x > 92) return "translateX(-100%)";
  return "translateX(-50%)";
}

/** Dense build timestamps need space even when adjacent values differ. */
export function visibleMarkLabels(marks: ReadonlyArray<ChartMark>): ReadonlyArray<boolean> {
  let last: { x: number; text: string } | null = null;
  const latest = marks.at(-1);
  return marks.map((mark) => {
    // Reserve the last label for the value shown in the chart header.
    if (mark.metric && latest && mark !== latest && latest.x - mark.x < 20) return false;
    const text = mark.matched.toFixed(3);
    const visible = last === null || (mark.metric
      ? mark.x - last.x >= 20
      : mark.x - last.x >= 8 || text !== last.text);
    if (visible) last = { x: mark.x, text };
    return visible;
  });
}

const STEM_MASK = "linear-gradient(to bottom, rgb(0 0 0 / 0.55), rgb(0 0 0 / 0.22) 60%, transparent 100%)";

const timelineChartView = TimelineChartDef.view((h, model) => {
  const chart = h.props.engine ? engineChartModel(h.props.engine) : chartModel(h.props.dashboard);
  const showLabel = visibleMarkLabels(chart.marks);
  const hoveredMark = model.hovered === null ? undefined : chart.marks[model.hovered];
  return h.div.class("relative h-[230px] border border-line bg-card").children(
    chart.hasLine
      ? h.svg.key("line").class("absolute inset-0 h-full w-full").attr("preserveAspectRatio", "none").attr("viewBox", "0 0 100 100").children(
        // The fill tapers from the line down to transparent so the area
        // reads as a glow under the line instead of a solid band.
        h.defs.key("defs").children(
          h.linearGradient.attr("id", AREA_GRADIENT_ID).attr("x1", "0").attr("x2", "0").attr("y1", "0").attr("y2", "1").children(
            h.stop.key("top").attr("offset", "0%").attr("stop-color", "var(--color-up)").attr("stop-opacity", "0.3"),
            h.stop.key("middle").attr("offset", "70%").attr("stop-color", "var(--color-up)").attr("stop-opacity", "0.14"),
            h.stop.key("bottom").attr("offset", "100%").attr("stop-color", "var(--color-up)").attr("stop-opacity", "0"),
          ),
        ),
        h.polygon.key("area").attr("fill", `url(#${AREA_GRADIENT_ID})`).attr("points", chart.areaPoints),
        h.polyline
          .key("polyline")
          .attr("fill", "none")
          .attr("points", chart.linePoints)
          .attr("stroke", "var(--color-up)")
          .attr("stroke-opacity", "0.9")
          .attr("stroke-width", "1.5")
          .attr("vector-effect", "non-scaling-stroke"),
      )
      : null,
    chart.marks.flatMap((mark, index) => {
      const key = `${mark.kind}-${index}`;
      return [
        h.span
          .key(`${key}:stem`)
          .attr("aria-hidden", "true")
          .class("pointer-events-none absolute z-[1] w-px -translate-x-1/2")
          .style({
            left: `${mark.x}%`,
            top: `calc(${mark.y}% + 7px)`,
            bottom: "0",
            backgroundImage: "linear-gradient(to bottom, var(--color-up) 55%, transparent 55%)",
            backgroundSize: "1px 5px",
            maskImage: STEM_MASK,
            webkitMaskImage: STEM_MASK,
          }),
        h.span
          .key(`${key}:dot`)
          .class("group absolute z-[2] -translate-x-1/2 -translate-y-1/2 cursor-default p-2")
          .on("pointerenter", TimelineChartMessage.EnteredMark({ index }))
          .on("pointerleave", TimelineChartMessage.LeftMark({ index }))
          .style({ left: `${mark.x}%`, top: `${mark.y}%` })
          .children(h.span.class(`block h-2.5 w-2.5 transition-transform group-hover:scale-150 ${markerClass(mark)}`)),
        showLabel[index]
          ? h.span
            .key(`${key}:label`)
            .class(`pointer-events-none absolute whitespace-nowrap text-[10px] ${model.hovered === index ? "text-fg" : "text-soft"}`)
            .style({ left: `${mark.x}%`, top: `calc(${mark.y}% - 22px)`, transform: mark.metric ? "translateX(-50%)" : markLabelTransform(mark),
              ...(mark.metric ? { maxWidth: "12%", overflow: "hidden", textOverflow: "ellipsis" } : {}),
            })
            .children(mark.metric === "exact functions" ? String(mark.matched) : mark.matched.toFixed(3))
          : null,
      ];
    }),
    hoveredMark ? MarkTooltip(h, { mark: hoveredMark }).key("tooltip") : null,
    h.props.engine && chart.hasData
      ? h.div.key("times").class("pointer-events-none absolute inset-x-[6%] bottom-1 flex justify-between gap-2 text-[10px] text-dim").children(
        chart.timeLabels.map((label, index) => h.span.key(String(index)).class("truncate").children(label)),
      )
      : null,
    !h.props.engine && !chart.hasData
      ? h.span.key("empty").class("absolute inset-0 flex items-center justify-center text-xs text-dim").children("No harness score history yet.")
      : null,
  );
});

export const TimelineChart = TimelineChartDef.make({
  init: () => ({ hovered: null }),
  update: {
    EnteredMark: ($, { index }) => $.evolve({ hovered: index }),
    // A leave after the pointer entered another mark keeps the newer hover.
    LeftMark: ($, { index }) => ($.model.hovered === index ? $.evolve({ hovered: null }) : $.model),
  },
  view: timelineChartView,
});
