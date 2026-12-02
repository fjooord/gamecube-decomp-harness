import { Subscription } from "@effect/ui";
import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { KnowledgeNavigatorMessage as M, KnowledgeNavigatorNoDeps, LoadEntities, SearchKnowledge } from "./KnowledgeNavigator.ts";

const props = { aliases: {}, game: "melee", manifest: null, file: "" };

describe("KnowledgeNavigator", () => {
  it.effect("story: a search waits for two letters, then asks the server once the query settles", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(KnowledgeNavigatorNoDeps, props);
      s.send(M.ChangedSection({ section: "search" })).send(M.UpdatedQuery({ query: "c" }));
      s.subscription(Subscription.keyOf("navigatorQuery", ["search", "c", "melee"]), M.ElapsedQueryDebounce({ section: "search", query: "c", game: "melee" }));
      assert.strictEqual(s.pending.length, 0);
      s.send(M.UpdatedQuery({ query: "camera" }));
      s.subscription(Subscription.keyOf("navigatorQuery", ["search", "camera", "melee"]), M.ElapsedQueryDebounce({ section: "search", query: "camera", game: "melee" }));
      assert.deepStrictEqual(s.pending[0]?.command.args, { query: "camera", game: "melee" });
      s.resolve(SearchKnowledge, M.SucceededSearchKnowledge({ hits: [] }));
      assert.deepStrictEqual(s.model.hits, []);
    }));

  it.effect("story: an entity kind loads its records; a change clears them and the paging", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(KnowledgeNavigatorNoDeps, props);
      s.send(M.ChangedSection({ section: "pattern" }));
      const key = Subscription.keyOf("navigatorQuery", ["pattern", "", "melee"]);
      s.subscription(key, M.ElapsedQueryDebounce({ section: "pattern", query: "", game: "melee" }));
      s.resolve(LoadEntities, M.FailedNavigatorLoad({ error: "down" }));
      s.send(M.ClickedMore({ step: 100 }));
      assert.deepStrictEqual([s.model.error, s.model.limit], ["down", 160]);
      s.subscription(key, M.ChangedNavigatorQuery());
      assert.deepStrictEqual([s.model.error, s.model.limit, s.model.entities], ["", 60, null]);
    }));
});
