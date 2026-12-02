// The evidence dialog's focus trap, driven with key events on a stand-in for the dialog.
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { evidenceFocusTrap } from "./KnowledgePage.ts";

const button = () => {
  const target = { focused: false, focus: () => { target.focused = true; } };
  return target;
};

describe("KnowledgePage evidence dialog", () => {
  it.effect("Tab from the last button wraps to the first, and Shift+Tab from the first wraps to the last", () =>
    Effect.scoped(Effect.gen(function*() {
      const first = button();
      const last = button();
      const document = { activeElement: last as unknown };
      const dialog = Object.assign(new EventTarget(), { ownerDocument: document, querySelectorAll: () => [first, last] }) as unknown as HTMLElement;
      yield* evidenceFocusTrap(dialog);
      const tab = Object.assign(new Event("keydown", { cancelable: true }), { key: "Tab", shiftKey: false });
      dialog.dispatchEvent(tab);
      expect([tab.defaultPrevented, first.focused]).toEqual([true, true]);
      document.activeElement = first;
      const back = Object.assign(new Event("keydown", { cancelable: true }), { key: "Tab", shiftKey: true });
      dialog.dispatchEvent(back);
      expect([back.defaultPrevented, last.focused]).toEqual([true, true]);
      const other = Object.assign(new Event("keydown", { cancelable: true }), { key: "a", shiftKey: false });
      dialog.dispatchEvent(other);
      expect(other.defaultPrevented).toBe(false);
    })));
});
