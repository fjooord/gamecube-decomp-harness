import { Subscription } from "@effect/ui";
import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testPageProps } from "@/components/details-rail/_lib/test-props";
import type { StandardRecord, StandardsPayload } from "@/lib/format";
import { LoadStandards, SaveStandard, StampDraft, StandardsPageMessage as M, StandardsPageNoDeps } from "./StandardsPage.ts";

const record = (id: string, family = "melee_conventions"): StandardRecord =>
  ({ id: `global_standard:${id}`, title: id, summary: ["one"], status: "accepted", family, do: [], doNot: [], evidenceRefs: [] }) as StandardRecord;
const payload = (records: Array<StandardRecord>) =>
  ({ records, examples: [], warnings: [], effectiveXml: "<a>\n`b`\n</a>", sourcePath: "/s" }) as unknown as StandardsPayload;

const queryKey = Subscription.keyOf("standardsQuery", ["melee", false, "/repo", "/state", "/graph.db"]);
const loaded = (records: Array<StandardRecord>) =>
  Effect.gen(function*() {
    const s = yield* Story.make(StandardsPageNoDeps, testPageProps());
    s.subscription(queryKey, M.ChangedStandardsQuery({ gameId: "melee", usePathOverrides: false, repoRoot: "/repo", stateDir: "/state", graphDbPath: "/graph.db" }))
      .resolve(LoadStandards, M.SucceededLoadStandards({ payload: payload(records) }));
    return s;
  });

describe("StandardsPage", () => {
  it.effect("story: the first standard is selected, and a reload keeps a selection that still exists", () =>
    Effect.gen(function*() {
      const s = yield* loaded([record("a"), record("b")]);
      assert.strictEqual(s.model.selectedId, "global_standard:a");
      s.send(M.ClickedRecord({ id: "global_standard:b" })).send(M.ClickedRetry())
        .resolve(LoadStandards, M.SucceededLoadStandards({ payload: payload([record("b")]) }));
      assert.strictEqual(s.model.selectedId, "global_standard:b");
      s.send(M.ClickedFamily({ family: "melee_conventions" })).send(M.ClickedFamily({ family: "x" }));
      assert.deepStrictEqual(s.model.collapsedFamilies, ["melee_conventions", "x"]);
    }));

  it.effect("story: a new draft is checked before it saves, and a save reloads the standards", () =>
    Effect.gen(function*() {
      const s = yield* loaded([record("a")]);
      s.send(M.ClickedNew()).resolve(StampDraft, M.CompletedStampDraft({ now: 36 }));
      assert.strictEqual(s.model.draft?.id, "global_standard:new-standard-10");
      s.send(M.ClickedSave());
      assert.deepStrictEqual(s.model.validationErrors, ["title is required.", "summary is required."]);
      const draft = s.model.draft;
      assert.isNotNull(draft);
      s.send(M.EditedDraft({ draft: { ...draft!, title: "New", summary: ["Why"] } })).send(M.ClickedSave()).expectExact(SaveStandard);
      s.resolve(SaveStandard, M.SucceededSaveStandard({ ok: true, errors: [] })).expectExact(LoadStandards);
      assert.strictEqual(s.model.draft, null);
      s.resolve(LoadStandards, M.SucceededLoadStandards({ payload: payload([record("a")]) }));
    }));

  it.effect("story: a refused save shows the server's errors and keeps the draft", () =>
    Effect.gen(function*() {
      const s = yield* loaded([record("a")]);
      s.send(M.ClickedEdit()).send(M.ClickedSave()).resolve(SaveStandard, M.SucceededSaveStandard({ ok: false, errors: ["duplicate id"] }));
      assert.deepStrictEqual(s.model.validationErrors, ["duplicate id"]);
      assert.strictEqual(s.model.draft?.id, "global_standard:a");
      s.send(M.ClickedRevert());
      assert.strictEqual(s.model.draft, null);
    }));
});
