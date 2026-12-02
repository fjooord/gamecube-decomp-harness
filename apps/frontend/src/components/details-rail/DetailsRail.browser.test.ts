// The resize Mount's body, driven with DOM events on stand-ins for the handle and its window.
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Stream } from "effect";
import { railResizeSteps } from "./DetailsRail.ts";

const pointer = (type: string, clientX = 0) => Object.assign(new Event(type, { cancelable: true }), { clientX });

describe("DetailsRail resize handle", () => {
  it.effect("a drag reports its start, the width from the pointer to the window's right edge, and its end", () =>
    Effect.gen(function*() {
      const view = Object.assign(new EventTarget(), { innerWidth: 1200 });
      const handle = Object.assign(new EventTarget(), { ownerDocument: { defaultView: view } }) as unknown as HTMLElement;
      const steps = yield* railResizeSteps(handle).pipe(Stream.take(4), Stream.runCollect, Effect.forkChild);
      yield* Effect.yieldNow;
      // A move before any press is no drag.
      view.dispatchEvent(pointer("pointermove", 100));
      const press = pointer("pointerdown");
      handle.dispatchEvent(press);
      expect(press.defaultPrevented).toBe(true);
      view.dispatchEvent(pointer("pointermove", 900));
      view.dispatchEvent(pointer("pointermove", 800));
      view.dispatchEvent(pointer("pointerup"));
      // After the release, moves report nothing.
      view.dispatchEvent(pointer("pointermove", 10));
      expect(Array.from(yield* Fiber.join(steps))).toEqual([
        { _tag: "Started" },
        { _tag: "Moved", width: 300 },
        { _tag: "Moved", width: 400 },
        { _tag: "Ended" },
      ]);
    }));
});
