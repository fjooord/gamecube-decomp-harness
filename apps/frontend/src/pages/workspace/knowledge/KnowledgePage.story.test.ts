import { Story } from "@effect/ui/testing";
import { HtmlCommand } from "@effect/ui/html";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testPageProps } from "@/components/details-rail/_lib/test-props";
import type { KnowledgeRecordResponse, KnowledgeUnitTargets, SubjectIdentity } from "./api";
import type { SourceManifest } from "./browser-model";
import {
  KnowledgePageMessage as M,
  KnowledgePageNoDeps,
  LoadKnowledgeRecord,
  LoadManifest,
  LoadSourceFile,
  LoadUnitTargets,
} from "./KnowledgePage.ts";

const manifest = {
  revision: "abcdef1234567",
  generatedAt: "",
  files: [
    { path: "src/melee/a.c", unit: "main/melee/a", targets: 1, facts: 0, lines: 3 },
    { path: "src/melee/cm/camera.c", unit: "main/melee/cm/camera", targets: 2, facts: 1, lines: 9 },
  ],
} as SourceManifest;
const unit = {
  unit: "main/melee/cm/camera",
  unit_entity: { id: "e1", locator: "main/melee/cm/camera", fact_count: 1 },
  targets: [{ stable_key: "main/melee/cm/camera:Camera_Init", target_id: "t1", kind: "function", symbol: "Camera_Init", address: null }],
} as unknown as KnowledgeUnitTargets;
const other: SubjectIdentity = { subjectKind: "target", id: "t9", kind: "function", stableKey: "main/melee/a:fn", unit: "main/melee/a", symbol: "fn", address: null, identityStatus: "" };
const record = (subject: SubjectIdentity) => ({ subject, facts: {}, links: [], ledger: { entries: [], total_count: 0 }, target_status: null, indexed_at: null }) as unknown as KnowledgeRecordResponse;

const keyOf = (s: { readonly subscriptions: ReadonlyArray<string> }, name: string) => s.subscriptions.find((key) => key.startsWith(`${name}:`)) ?? "";

describe("KnowledgePage", () => {
  it.effect("story: the game's manifest opens camera.c, its unit record is selected, and its knowledge loads", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(KnowledgePageNoDeps, testPageProps());
      s.subscription(keyOf(s, "game"), M.ChangedGame({ game: "melee" })).resolve(LoadManifest, M.SucceededLoadManifest({ manifest }));
      assert.strictEqual(s.model.file?.path, "src/melee/cm/camera.c");
      s.subscription(keyOf(s, "source"), M.ChangedSourceQuery({ game: "melee", path: "src/melee/cm/camera.c", unit: "main/melee/cm/camera" }));
      s.resolve(LoadUnitTargets, M.SucceededLoadUnitTargets({ unit }));
      s.resolve(LoadSourceFile, M.FailedLoadSource({ error: "Source preview unavailable. Refresh the source export for this game." }));
      assert.strictEqual(s.model.selected?.id, "e1");
      s.subscription(keyOf(s, "record"), M.ChangedRecordQuery({ game: "melee", key: "entity:e1" }));
      assert.strictEqual(s.model.loading, true);
      s.resolve(LoadKnowledgeRecord, M.SucceededLoadKnowledgeRecord({ record: record(s.model.selected!) }));
      assert.strictEqual(s.model.loading, false);
    }));

  it.effect("story: a subject in another file opens that file, and Back returns to the last subject", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(KnowledgePageNoDeps, testPageProps());
      s.subscription(keyOf(s, "game"), M.ChangedGame({ game: "melee" })).resolve(LoadManifest, M.SucceededLoadManifest({ manifest }));
      s.subscription(keyOf(s, "source"), M.ChangedSourceQuery({ game: "melee", path: "src/melee/cm/camera.c", unit: "main/melee/cm/camera" }))
        .resolve(LoadUnitTargets, M.SucceededLoadUnitTargets({ unit }))
        .resolve(LoadSourceFile, M.FailedLoadSource({ error: "x" }));
      s.send(M.ClickedSubject({ subject: other }));
      assert.deepStrictEqual([s.model.selected?.id, s.model.file?.path, s.model.history.length], ["t9", "src/melee/a.c", 1]);
      // A unit record has no file of its own, so Back keeps the open file, as the React browser did.
      s.send(M.ClickedBack());
      assert.deepStrictEqual([s.model.selected?.id, s.model.file?.path, s.model.history.length], ["e1", "src/melee/a.c", 0]);
      s.send(M.ClickedEvidence({ evidence: { id: "v", kind: "code", locator: "code://rev/src/melee/a.c#L7", digest: null, why: "", captured_at: "" } }))
        .resolve(HtmlCommand.Focus, { found: true });
      s.send(M.ClickedOpenCitedSource({ path: "src/melee/a.c", line: 7 }));
      assert.deepStrictEqual([s.model.file?.path, s.model.jumpLine, s.model.evidence], ["src/melee/a.c", 7, null]);
    }));
});
