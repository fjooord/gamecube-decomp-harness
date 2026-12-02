import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { SourceFileView } from "../browser-model";
import { nextMatch, SourceReader, SourceReaderEvents, SourceReaderMessage as M } from "./SourceReader.ts";

const source = {
  path: "src/melee/cm/camera.c",
  unit: "main/melee/cm/camera",
  targets: 1,
  facts: 0,
  lines: 4,
  revision: "r",
  canonical: "void fn_1(void);\nint x;\nvoid fn_1(void) {}\nint y;",
  rendered: "void Camera_Init(void);\nint x;\nvoid Camera_Init(void) {}\nint y;",
  symbols: [{ canonical: "fn_1", proposed: "Camera_Init", confidence: 0.9, subject: "main/melee/cm/camera:fn_1", status: "substituted" }],
  definitions: {},
} as SourceFileView;

describe("SourceReader", () => {
  it.effect("story: Find next walks the matches and wraps, asking the browser to jump to each", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(SourceReader, { source, error: "", activeKey: null, jumpLine: 0 });
      s.send(M.UpdatedFind({ find: "camera_init" })).send(M.SubmittedFind()).emitted(SourceReaderEvents.RequestedLine({ line: 1 }));
      s.send(M.SubmittedFind()).emitted(SourceReaderEvents.RequestedLine({ line: 3 }));
      s.send(M.SubmittedFind()).emitted(SourceReaderEvents.RequestedLine({ line: 1 }));
      assert.strictEqual(s.model.findSeq, 3);
      s.send(M.ClickedCanonical()).send(M.UpdatedFind({ find: "camera_init" })).send(M.SubmittedFind());
      assert.strictEqual(s.model.findSeq, 3);
    }));

  it.effect("story: a symbol opens its target and clears the jump", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(SourceReader, { source, error: "", activeKey: null, jumpLine: 3 });
      s.send(M.ClickedSymbol({ key: "main/melee/cm/camera:fn_1" }));
      s.emitted(
        SourceReaderEvents.RequestedLine({ line: 0 }),
        SourceReaderEvents.RequestedSubject({
          subject: { subjectKind: "target", id: "main/melee/cm/camera:fn_1", kind: "function", stableKey: "main/melee/cm/camera:fn_1", unit: "main/melee/cm/camera", symbol: "fn_1", address: null, identityStatus: "current" },
        }),
      );
      assert.strictEqual(nextMatch([[{ text: "a", tone: "" }]], "b", -1), -1);
    }));
});
