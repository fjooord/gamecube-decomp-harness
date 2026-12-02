/**
 * The app's shared controls and panels as view functions. Each takes the
 * caller's h, so a handler option returns the caller's message.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { JsonObject } from "@/lib/format"
import { unverifiedMatch } from "@/lib/verification"

// A React child as an Effect UI child: a number is text, a boolean renders nothing, and nested lists are flattened.
type ViewFlat<T> = T extends ReadonlyArray<infer U> ? ViewFlat<U> : T
type ViewChild<T> = T extends number ? string : T extends boolean ? undefined : T extends ReadonlyArray<infer U> ? Array<ViewFlat<ViewChild<U>>> : T
export const viewChild = <T>(value: T): ViewChild<T> =>
  (Array.isArray(value)
    ? value.flat(Infinity).map(viewChild)
    : typeof value === "number"
    ? String(value)
    : typeof value === "boolean"
    ? undefined
    : value) as ViewChild<T>

// A React attribute value: null, undefined and booleans leave the attribute out.
export const viewAttr = (value: unknown): string | undefined =>
  value === null || value === undefined || typeof value === "boolean" ? undefined : String(value)

// A React aria-, data- or booleanish value: booleans render as "true" and "false".
export const viewAria = (value: unknown): string | undefined => (value === null || value === undefined ? undefined : String(value))

export type ButtonTone = "default" | "primary" | "warning" | "danger"

const buttonTone: Record<ButtonTone, string> = {
  default: "border-line2 bg-raised text-soft hover:border-faint hover:text-fg",
  primary: "border-up/50 bg-up/10 text-up hover:bg-up/20",
  warning: "border-warn/50 bg-warn/10 text-warn hover:bg-warn/20",
  danger: "border-down/50 bg-down/10 text-down hover:bg-down/20",
}

export interface ButtonOptions<M> {
  readonly children: View.Input<M>
  readonly className?: string | undefined
  readonly icon?: View.Input<M>
  readonly tone?: ButtonTone | undefined
  readonly disabled?: boolean | undefined
  readonly title?: string | undefined
  readonly type?: "button" | "submit" | undefined
  readonly ariaLabel?: string | undefined
  readonly onClick?: M | undefined
}

/** The React Button: an icon, then the label in a span. */
export const Button = <M>(h: Html.H<M>, options: ButtonOptions<M>) => {
  const button = h.button
    .class(`inline-flex min-h-7 items-center justify-center gap-1.5 border px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.08em] disabled:cursor-not-allowed disabled:opacity-45 ${buttonTone[options.tone ?? "default"]} ${options.className ?? ""}`)
    .attr("type", options.type)
    .attr("title", options.title)
    .attr("aria-label", options.ariaLabel)
    .disabled(options.disabled ?? false)
  return (options.onClick === undefined ? button : button.on("click", options.onClick))
    .children(viewChild(options.icon), h.span.children(viewChild(options.children)))
}

export interface FieldOptions<M> {
  readonly label: string
  readonly className?: string | undefined
  readonly type?: string | undefined
  readonly value: string | number
  readonly min?: number | undefined
  readonly max?: number | undefined
  readonly step?: number | undefined
  readonly placeholder?: string | undefined
  readonly disabled?: boolean | undefined
  readonly title?: string | undefined
  readonly onInput?: ((value: string) => M) | undefined
}

/** A labelled input: the label text in a span, then the input. */
export const Field = <M>(h: Html.H<M>, options: FieldOptions<M>) => {
  const input = h.input
    .class("mt-1.5 text-[13px] normal-case tracking-normal")
    .attr("type", options.type)
    .attr("min", viewAttr(options.min))
    .attr("max", viewAttr(options.max))
    .attr("step", viewAttr(options.step))
    .attr("placeholder", options.placeholder)
    .attr("title", options.title)
    .disabled(options.disabled ?? false)
    .value(String(options.value))
  const onInput = options.onInput
  return h.label
    .class(`mb-3 block text-[10px] uppercase tracking-[0.08em] text-dim ${options.className ?? ""}`)
    .attr("title", options.title)
    .children(h.span.children(options.label), onInput === undefined ? input : input.on("input", ({ value }) => onInput(value)))
}

export type SelectFieldOption = string | number | { readonly label: string; readonly value: string | number }

const selectOptionValue = (option: SelectFieldOption): string | number => (typeof option === "object" ? option.value : option)
const selectOptionLabel = (option: SelectFieldOption): string | number => (typeof option === "object" ? option.label : option)

export interface SelectFieldOptions<M> {
  readonly label: string
  readonly options: ReadonlyArray<SelectFieldOption>
  readonly value: string | number
  readonly className?: string | undefined
  readonly disabled?: boolean | undefined
  readonly title?: string | undefined
  readonly onChange?: ((value: string) => M) | undefined
}

/** A labelled select: the label text in a span, then the select with one option per choice. */
export const SelectField = <M>(h: Html.H<M>, options: SelectFieldOptions<M>) => {
  const select = h.select
    .class("mt-1.5 text-[13px] normal-case tracking-normal")
    .attr("title", options.title)
    .disabled(options.disabled ?? false)
    .value(String(options.value))
  const onChange = options.onChange
  return h.label
    .class(`mb-3 block text-[10px] uppercase tracking-[0.08em] text-dim ${options.className ?? ""}`)
    .attr("title", options.title)
    .children(
      h.span.children(options.label),
      (onChange === undefined ? select : select.on("change", ({ value }) => onChange(value))).children(
        options.options.map((option) =>
          h.option
            .key(String(selectOptionValue(option)))
            .attr("value", String(selectOptionValue(option)))
            .children(String(selectOptionLabel(option))),
        ),
      ),
    )
}

export interface CheckboxFieldOptions<M> {
  readonly label: string
  readonly checked: boolean
  readonly disabled?: boolean | undefined
  readonly title?: string | undefined
  readonly onChange?: ((checked: boolean) => M) | undefined
}

/** A checkbox, then its label text in a span, inside one label. */
export const CheckboxField = <M>(h: Html.H<M>, options: CheckboxFieldOptions<M>) => {
  const input = h.input
    .class("min-h-4 w-4")
    .attr("type", "checkbox")
    .disabled(options.disabled ?? false)
    .checked(options.checked)
  const onChange = options.onChange
  return h.label
    .class("mt-2 flex items-center gap-2.5 text-xs text-dim")
    .attr("title", options.title)
    .children(onChange === undefined ? input : input.on("change", ({ checked }) => onChange(checked)), h.span.children(options.label))
}

export const UNVERIFIED_TONE = "text-[color:var(--ds-color-status-warning-text,var(--color-status-warning))]";

export const PanelSection = <M>(h: Html.H<M>, { children, className = "" }: { children: View.Input<M>; className?: string }) => {
  return h.section.class(`border border-line bg-panel p-4 ${className}`).children(viewChild(children));
}

export const PanelTitle = <M>(h: Html.H<M>, { children, className = "" }: { children: View.Input<M>; className?: string }) => {
  return h.div.class(`panel-heading ${className}`).children(viewChild(children));
}

export const PanelHeader = <M>(h: Html.H<M>, { right, title }: { right?: View.Input<M>; title: View.Input<M> }) => {
  return (
    h.div.class("flex h-7 items-center justify-between gap-2").children(PanelTitle(h, { className: "mb-0 min-w-0 flex-1", children: viewChild(title) }), viewChild(right))
  );
}

export const EmptyState = <M>(h: Html.H<M>, { children, className = "" }: { children: View.Input<M>; className?: string }) => {
  return h.div.class(`border border-dashed border-line2 bg-card p-4 text-center text-dim ${className}`).children(viewChild(children));
}

export const Pill = <M>(h: Html.H<M>, { state }: { state: string }) => {
  const tone =
    state === "running" || state === "detached"
      ? "status-tag-live"
      : state === "stopping"
        ? "status-tag-warn"
        : "";
  return (
    h.span.class(`status-tag ${tone}`).children(h.span.class("lamp"), viewChild(state))
  );
}

export const UnverifiedBadge = <M>(h: Html.H<M>, { row }: { row: JsonObject | null | undefined }) => {
  const view = unverifiedMatch(row);
  if (!view) return null;
  return (
    h.span.class(viewAttr([
        "status-tag min-w-0 shrink-0",
        "border-[color:var(--ds-color-status-warning-line,var(--color-status-warning-border))]",
        "bg-[color:var(--ds-color-status-warning-soft,var(--color-status-warning-fill))]",
        "px-[var(--ds-space-1-5,calc(var(--spacing)*1.5))] py-[var(--ds-space-0,0)]",
        UNVERIFIED_TONE,
      ].join(" "))).attr("title", viewAttr(view.title)).children(viewChild(view.label))
  );
}

export const LabelWithUnverified = <M>(h: Html.H<M>, { label, row, className = "" }: { label: View.Input<M>; row: JsonObject | null | undefined; className?: string }) => {
  return (
    h.span.class(`flex min-w-0 items-center gap-[var(--ds-space-1-5,calc(var(--spacing)*1.5))] ${className}`).children(h.span.class("min-w-0 overflow-hidden text-ellipsis").children(viewChild(label)), UnverifiedBadge(h, { row: row }))
  );
}

export const StackCell = <M>(h: Html.H<M>, { primary, secondary }: { primary: View.Input<M>; secondary?: View.Input<M> }) => {
  return (
    [h.span.class("block min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-fg").children(viewChild(primary)), viewChild(secondary ? h.span.class("mt-0.5 block min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[11px] text-dim").children(viewChild(secondary)) : null)].flat()
  );
}

export const StatCard = <M>(h: Html.H<M>, { label, tone = "text-soft", value, wrap = false }: { label: string; tone?: string; value: View.Input<M>; wrap?: boolean }) => {
  return (
    h.div.class("min-w-0 border border-line bg-card px-2.5 py-2").children(h.div.class("text-[10px] font-bold uppercase tracking-[0.1em] text-dim").children(viewChild(label)), h.div.class(`mt-1 min-w-0 text-sm ${wrap ? "break-all whitespace-normal" : "overflow-hidden text-ellipsis whitespace-nowrap"} ${tone}`).children(viewChild(value)))
  );
}

export const PageHeader = <M>(h: Html.H<M>, { kicker, right, title }: { kicker: string; right?: View.Input<M>; title: string }) => {
  return (
    h.header.class("flex h-[68px] shrink-0 items-center gap-3 border-b border-line bg-panel px-4 py-3").children(h.div.class("min-w-0 flex-1").children(h.div.class("text-[10px] font-bold uppercase tracking-[0.16em] text-dim").children(viewChild(kicker)), h.h2.class("m-0 mt-1 overflow-hidden text-ellipsis whitespace-nowrap text-[18px] font-bold tracking-normal text-fg").children(viewChild(title))), viewChild(right ? h.div.class("ml-auto flex shrink-0 items-center justify-end gap-2").children(viewChild(right)) : null))
  );
}

export const InfoRows = <M>(h: Html.H<M>, { rows }: { rows: Array<[string, View.Input<M>, string?]> }) => {
  return (
    h.div.class("overflow-hidden border border-line bg-card").children(viewChild(rows.map(([label, value, tone = "text-soft"]) => (
        h.div.class("grid min-h-8 grid-cols-[120px_minmax(0,1fr)] items-center gap-2 border-t border-line px-2.5 py-1.5 first:border-t-0").key(String(label)).children(h.span.class("text-[10px] font-bold uppercase tracking-[0.1em] text-dim").children(viewChild(label)), h.span.class(`min-w-0 overflow-hidden text-ellipsis whitespace-nowrap ${tone}`).children(viewChild(value)))
      ))))
  );
}

export const MiniRows = <M>(h: Html.H<M>, {
  rows,
}: {
  rows: Array<{
    label: string;
    title?: string;
    tone?: string;
    value: string;
  }>;
}) => {
  return (
    h.div.class("grid gap-1 text-[11px]").children(viewChild(rows.map((row) => (
        h.div.class("grid min-w-0 grid-cols-[82px_minmax(0,1fr)] items-center gap-2").key(String(row.label)).children(h.span.class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[9px] font-bold uppercase tracking-[0.08em] text-dim").children(viewChild(row.label)), h.span.class(`min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-medium ${row.tone ?? "text-soft"}`).attr("title", viewAttr(row.title ?? row.value)).children(viewChild(row.value || "-")))
      ))))
  );
}

export const List = <M>(h: Html.H<M>, { empty, values }: { empty: string; values: string[] }) => {
  if (values.length === 0) return h.p.class("m-0 text-xs text-dim").children(viewChild(empty));
  return (
    h.ul.class("m-0 grid gap-1.5 p-0 text-xs text-soft").children(viewChild(values.map((value) => (
        h.li.class("min-w-0 list-none overflow-hidden text-ellipsis whitespace-nowrap").key(String(value)).attr("title", viewAttr(value)).children(viewChild(value))
      ))))
  );
}

export const NavItem = <M>(h: Html.H<M>, { active, description, icon, label, onClick }: { active: boolean; description: string; icon: View.Input<M>; label: string; onClick: () => M }) => {
  return (
    h.button.attr("aria-current", viewAria(active ? "page" : undefined) as Html.Attributes["aria-current"]).class(`flex h-8 items-center gap-3 border pl-[34%] pr-2.5 ${
        active ? "border-up/60 bg-up/[0.03] text-fg" : "border-line bg-card text-soft hover:border-line2 hover:bg-raised"
      }`).on("click", onClick).attr("title", viewAttr(description)).attr("type", "button").children(h.span.class(`flex h-5 w-5 shrink-0 items-center justify-center [&>svg]:block ${active ? "text-up" : "text-dim"}`).children(viewChild(icon)), h.span.class("overflow-hidden text-ellipsis whitespace-nowrap text-[11px] font-bold uppercase tracking-[0.1em]").children(viewChild(label)))
  );
}

export const SubNav = <M>(h: Html.H<M>, { items }: { items: Array<{ active: boolean; id: string; label: string; onClick: () => M }> }) => {
  return (
    h.nav.class("flex flex-wrap gap-x-3 gap-y-1.5").attr("role", "tablist").children(viewChild(items.map((item) => (
        h.button.attr("aria-current", viewAria(item.active ? "page" : undefined) as Html.Attributes["aria-current"]).attr("aria-selected", viewAria(item.active) as Html.Attributes["aria-selected"]).class(`min-h-7 border px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.08em] ${
            item.active ? "border-line2 bg-raised text-fg" : "border-line bg-card text-dim hover:border-line2 hover:text-soft"
          }`).key(String(item.id)).on("click", item.onClick).attr("role", "tab").attr("type", "button").children(viewChild(item.label))
      ))))
  );
}
