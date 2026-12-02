// generated from src/components/details-rail/_components/worker-reports/epoch-selector.tsx@cd44bf3f475fc85996746027a2d0cb5fa32fa2360e85fc8f67d589e6249e6d1d
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { num, text } from "@/lib/format"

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

// A React aria-, data- or booleanish value: booleans render as "true" and "false".
const viewAria = (value: unknown): string | undefined => (value === null || value === undefined ? undefined : String(value))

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

export type EpochOption = { count: number; id: string; label: string; ordinal: number };

export const ALL_EPOCHS = "all";

const UNKNOWN_EPOCH = "unknown";

export function currentEpochId(options: EpochOption[]): string {
  return options.find((option) => option.id !== ALL_EPOCHS)?.id ?? ALL_EPOCHS;
}

function sliderEpochOptions(options: EpochOption[]): EpochOption[] {
  return options
    .filter((option) => option.id !== ALL_EPOCHS)
    .sort((left, right) => {
      if (left.id === UNKNOWN_EPOCH) return -1;
      if (right.id === UNKNOWN_EPOCH) return 1;
      if (Number.isFinite(left.ordinal) && Number.isFinite(right.ordinal)) return left.ordinal - right.ordinal;
      return left.id.localeCompare(right.id);
    });
}

export const EpochSelector = <M>(h: Html.H<M>, {
  onSelect,
  options,
  selectedEpoch,
}: {
  onSelect: (epochId: string) => M;
  options: EpochOption[];
  selectedEpoch: string;
}) => {
  const epochs = sliderEpochOptions(options);
  if (epochs.length <= 1) return null;
  const currentId = currentEpochId(options);
  const selectedIsAll = selectedEpoch === ALL_EPOCHS;
  const selectedId = selectedIsAll ? currentId : selectedEpoch;
  const selectedIndex = Math.max(0, epochs.findIndex((option) => option.id === selectedId));
  const selectedOption = selectedIsAll ? options.find((option) => option.id === ALL_EPOCHS) : epochs[selectedIndex];
  const oldest = epochs[0];
  const newest = epochs[epochs.length - 1];
  return (
    h.div.class("grid gap-2 border-b border-line px-2 pb-2").children(h.div.class("flex min-h-7 items-center justify-between gap-2").children(h.div.class("min-w-0").children(h.span.class("mr-1 text-[10px] font-bold uppercase tracking-[0.1em] text-dim").children("Epoch"), h.span.class("text-xs text-soft").children(viewChild(selectedIsAll ? "All Epochs" : selectedOption?.label ?? "Current Epoch"), h.span.class("ml-1 text-faint").children(viewChild(num(selectedOption?.count)), " states"), viewChild(!selectedIsAll && selectedOption?.id === currentId ? h.span.class("ml-1 text-up").children("current") : null))), h.button.attr("aria-pressed", viewAria(selectedIsAll) as Html.Attributes["aria-pressed"]).class(`min-h-7 shrink-0 rounded-none border px-2 py-1 text-xs ${
            selectedIsAll ? "border-line2 bg-raised text-fg" : "border-line bg-card text-dim hover:border-line2 hover:text-soft"
          }`).on("click", () => onSelect(ALL_EPOCHS)).attr("type", "button").children("All ", h.span.class("text-faint").children(viewChild(num(options.find((option) => option.id === ALL_EPOCHS)?.count))))), h.div.class("relative min-h-7 px-1").children(h.div.attr("aria-hidden", viewAria(true) as Html.Attributes["aria-hidden"]).class("pointer-events-none absolute left-2 right-2 top-1/2 z-20 h-3 -translate-y-1/2").children(h.span.class("absolute left-0 right-0 top-1/2 h-px -translate-y-1/2 bg-line2/80"), viewChild(epochs.map((option, index) => {
            const left = epochs.length > 1 ? (index / (epochs.length - 1)) * 100 : 0;
            const selected = !selectedIsAll && index === selectedIndex;
            const current = option.id === currentId;
            return (
              h.span.class(`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 ${
                  selected
                    ? "h-3.5 w-[2px] bg-fg"
                    : current
                      ? "h-3 w-[2px] bg-up/80"
                      : "h-2 w-px bg-line2/80"
                }`).key(String(option.id)).style(viewStyle({ left: `${left}%` }))
            );
          }))), h.input.attr("aria-label", "Select worker report epoch").class("epoch-range relative z-10 w-full").attr("max", viewAttr(epochs.length - 1)).attr("min", "0").on("input", ({ value }) => onSelect(epochs[Number(value)]?.id ?? currentId)).attr("step", "1").attr("type", "range").value(viewAttr(selectedIndex) ?? "")), h.div.class("flex items-center justify-between gap-2 text-[10px] uppercase tracking-[0.08em] text-faint").children(h.span.class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap").children(viewChild(oldest?.label ?? "Oldest")), h.span.class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-right").children(viewChild(newest?.label ?? "Current"))))
  );
}
