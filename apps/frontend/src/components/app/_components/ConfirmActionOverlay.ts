/**
 * The in-UI confirmation of an operator action (window.confirm is banned:
 * native dialogs wedge the tab under automation). The confirm button fires
 * the action; Escape (the App's document Subscription), the backdrop and
 * Cancel abort it.
 */
import type { Html } from "@effect/ui/html";
import { Button, type ButtonTone } from "@/components/primitives";
import { AlertTriangle } from "@/icons";

export type ConfirmTone = ButtonTone;

export interface ConfirmActionRequest {
  readonly message: string;
  readonly confirmLabel: string;
  readonly tone: ConfirmTone;
}

export const ConfirmActionOverlay = <M>(h: Html.H<M>, options: {
  readonly request: ConfirmActionRequest;
  readonly onCancel: M;
  readonly onConfirm: M;
}) =>
  h.div
    .attr("aria-modal", "true")
    .class("fixed inset-0 z-[120] flex items-center justify-center bg-ink/70 p-4")
    .attr("role", "alertdialog")
    .children(
      // The backdrop: a click outside the panel cancels.
      h.div.key("backdrop").attr("aria-hidden", "true").class("absolute inset-0").on("click", options.onCancel),
      h.div
        .key("panel")
        .class("relative w-full max-w-[440px] border border-line bg-panel p-4 shadow-[0_0_0_1px_rgba(0,0,0,0.4)]")
        .children(
          h.div.class("mb-2 inline-flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-[0.08em] text-down").children(
            AlertTriangle(h, { size: 11 }),
            " Confirm required",
          ),
          h.p.class("m-0 whitespace-pre-line text-xs leading-5 text-soft").children(options.request.message),
          h.div.class("mt-3 flex items-center justify-end gap-2").children(
            Button(h, { onClick: options.onCancel, type: "button", children: "Cancel" }),
            Button(h, { onClick: options.onConfirm, tone: options.request.tone, type: "button", children: options.request.confirmLabel }),
          ),
        ),
    );
