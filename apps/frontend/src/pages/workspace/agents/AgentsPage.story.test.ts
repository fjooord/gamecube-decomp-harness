import { Component } from "@effect/ui";
import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testForm, testPageProps } from "@/components/details-rail/_lib/test-props";
import { WorkspacePageEvents } from "@/pages/workspace/_lib/page";
import {
  AgentsPageMessage as M,
  AgentsPageNoDeps,
  LoadKernelAgents,
  ReadPreviewTarget,
  ReplacePreviewTarget,
  ResetStyleSettings,
} from "./AgentsPage.ts";

const props = testPageProps({ route: { kind: "workspace", section: "agents", gameId: "melee" } });
const query = {
  gameId: "melee",
  usePathOverrides: false,
  repoRoot: testForm.repoRoot,
  stateDir: testForm.stateDir,
  graphDbPath: testForm.graphDbPath,
  target: "unit:fn",
  previousAttempt: "rollback" as const,
  compilerDelta: "present" as const,
};

const started = Effect.gen(function*() {
  const s = yield* Story.make(AgentsPageNoDeps, props);
  s.resolve(ReadPreviewTarget, M.CompletedReadPreviewTarget({ target: "unit:fn" }));
  return s;
});

describe("AgentsPage", () => {
  it.effect("story: the URL's preview target seeds the form, and the agents load for it", () =>
    Effect.gen(function*() {
      const s = yield* started;
      assert.strictEqual(s.model.previewTargetDraft, "unit:fn");
      const key = s.subscriptions.find((entry) => entry.startsWith("agentsQuery"));
      assert.isDefined(key);
      s.subscription(key ?? "", M.ChangedAgentsQuery(query)).expectExact(LoadKernelAgents);
      assert.deepStrictEqual(s.pending[0]?.command.args, query);
      s.resolve(LoadKernelAgents, M.FailedLoadKernelAgents({ error: "kernel is off" }));
      assert.deepStrictEqual([s.model.loading, s.model.error], [false, "kernel is off"]);
    }));

  it.effect("story: Apply trims the draft and writes it to the URL; a pick navigates and keeps the target", () =>
    Effect.gen(function*() {
      const s = yield* started;
      s.send(M.UpdatedPreviewTargetDraft({ value: "  main/x:y  " })).send(M.SubmittedPreviewTarget());
      assert.deepStrictEqual([s.model.previewTarget, s.model.previewTargetDraft], ["main/x:y", "main/x:y"]);
      assert.deepStrictEqual(s.pending[0]?.command.args, { target: "main/x:y" });
      s.resolve(ReplacePreviewTarget, Component.noop);
      s.send(M.RequestedSelectedNameCatalog({ name: "librarian-v2" }))
        .emitted(WorkspacePageEvents.RequestedNavigate({ route: { kind: "workspace", section: "agents", agent: "librarian-v2", gameId: "melee" } }))
        .resolve(ReplacePreviewTarget, Component.noop);
      s.send(M.RequestedModelCatalog({ model: "gpt-6.1-sol" })).emitted(WorkspacePageEvents.RequestedForm({ patch: { model: "gpt-6.1-sol" } }));
    }));

  it.effect("story: the style sidebar opens, resizes within bounds, resets and closes", () =>
    Effect.gen(function*() {
      const s = yield* started;
      s.send(M.ClickedStyleToggle());
      assert.strictEqual(s.model.styleOpen, true);
      s.send(M.RequestedWidthStyleSidebar({ width: 10 }));
      assert.isAbove(s.model.styleWidth, 10);
      s.send(M.RequestedResetStyleSidebar()).resolve(ResetStyleSettings, Component.noop);
      s.send(M.RequestedCloseStyleSidebar());
      assert.strictEqual(s.model.styleOpen, false);
    }));
});
