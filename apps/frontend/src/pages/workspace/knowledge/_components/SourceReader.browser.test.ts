// The code pane's Mount body, driven with DOM events on a stand-in for the pane.
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Queue, Stream } from "effect";
import { codeViewport, type ScrollTarget } from "./SourceReader.ts";

describe("SourceReader code pane", () => {
  it.effect("reports the scroll and height, and scrolls to a jump and to each find", () =>
    Effect.gen(function*() {
      const pane = Object.assign(new EventTarget(), { scrollTop: 0, clientHeight: 400, ownerDocument: { defaultView: {} } }) as unknown as HTMLElement;
      const changes = yield* Queue.unbounded<ScrollTarget>();
      const reports = yield* codeViewport(pane, { jumpLine: 10, findSeq: 0, findLine: 0 }, Stream.fromQueue(changes)).pipe(
        Stream.take(3),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      // The first jump scrolled three lines above line 10.
      expect(pane.scrollTop).toBe(7 * 21);
      yield* Queue.offer(changes, { jumpLine: 10, findSeq: 1, findLine: 40 });
      yield* Effect.yieldNow;
      expect(pane.scrollTop).toBe(37 * 21);
      pane.dispatchEvent(new Event("scroll"));
      pane.scrollTop = 5;
      pane.dispatchEvent(new Event("scroll"));
      expect(Array.from(yield* Fiber.join(reports))).toEqual([
        { scrollTop: 147, height: 400 },
        { scrollTop: 777, height: 400 },
        { scrollTop: 5, height: 400 },
      ]);
    }));
});
