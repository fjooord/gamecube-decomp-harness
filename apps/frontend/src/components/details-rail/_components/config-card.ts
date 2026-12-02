/** A titled card around a group of config fields. */
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { Settings } from "@/icons";

export const twoColumnConfigFieldClass =
  "mb-0 grid grid-cols-[minmax(8rem,0.75fr)_minmax(0,1.25fr)] items-center gap-4 [&>span]:text-[11px] [&>span]:font-semibold [&>span]:tracking-[0.1em] [&>span]:text-soft [&>input]:mt-0 [&>select]:mt-0";

export const ConfigCard = <M, C extends View.Children<M>>(h: Html.H<M>, { children, label }: { readonly children: C; readonly label: string }) =>
  h.section.class("grid min-w-0 gap-4 border border-line2 bg-card p-4 text-fg").children(
    h.div.class("flex min-w-0 items-center gap-2 text-soft").children(
      Settings(h, { size: 15 }),
      h.span.class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs font-bold uppercase tracking-[0.12em] text-fg").children(label),
    ),
    h.div.class("min-w-0").children(children),
  );
