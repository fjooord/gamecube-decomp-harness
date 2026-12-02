/** The workspace's error strip: the last operator error, with a dismiss button. */
import type { Html } from "@effect/ui/html";
import { AlertTriangle } from "@/icons";

export const ErrorStrip = <M>(h: Html.H<M>, { error, onDismiss }: { readonly error: string; readonly onDismiss: M }) =>
  error
    ? h.div.class("flex w-full shrink-0 items-start gap-2.5 border-b border-down/40 bg-down/10 px-3 py-1.5 text-xs text-down").children(
      AlertTriangle(h, { className: "mt-0.5 shrink-0", size: 14 }),
      h.span.class("min-w-0 flex-1 whitespace-normal break-words").attr("title", error).children(error),
      h.button.class("ml-auto shrink-0 whitespace-nowrap text-down/80 hover:text-down").on("click", onDismiss).attr("type", "button").children("dismiss"),
    )
    : null;
