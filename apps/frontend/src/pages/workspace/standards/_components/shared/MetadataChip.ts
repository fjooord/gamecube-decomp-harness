/** A small label and value chip; nothing when the value is empty. */
import type { Html } from "@effect/ui/html";

export const MetadataChip = <M>(h: Html.H<M>, { label, value }: { readonly label?: string | undefined; readonly value?: string | number | boolean | null | undefined }) => {
  if (value === undefined || value === null || value === "") return null;
  return h.span
    .class("inline-flex min-h-[22px] max-w-full items-center gap-1.5 border border-line bg-card px-1.5 py-px text-[10px] leading-snug")
    .attr("title", String(value))
    .children(
      label ? h.span.class("uppercase tracking-[0.06em] text-faint").children(label) : null,
      h.span.class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-semibold text-soft").children(String(value)),
    );
};
