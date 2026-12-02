import { Subscription } from "@effect/ui";
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testPageProps } from "@/components/details-rail/_lib/test-props";
import type { StandardRecord, StandardsPayload } from "@/lib/format";
import { WorkspacePageEvents } from "@/pages/workspace/_lib/page";
import { LoadStandards, StandardsPageMessage as M, StandardsPageNoDeps } from "./StandardsPage.ts";

const record = (id: string, family = "melee_conventions"): StandardRecord =>
  ({ id: `global_standard:${id}`, title: id, summary: ["one"], status: "accepted", family, do: [], doNot: [], evidenceRefs: [] }) as StandardRecord;
const payload = (records: Array<StandardRecord>) =>
  ({ records, examples: [], warnings: [], effectiveXml: "<a>\n`b`\n</a>", sourcePath: "/s" }) as unknown as StandardsPayload;
const queryKey = Subscription.keyOf("standardsQuery", ["melee", false, "/repo", "/state", "/graph.db"]);
const route = { kind: "workspace" as const, section: "standards" as const, gameId: "melee" };

describe("StandardsPage", () => {
  it.effect("scene: the editor lists the standards by family and shows the selected one", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(StandardsPageNoDeps, testPageProps({ route }));
      s.expect(Locator.text("Loading standards…")).toExist()
        .subscription(queryKey, M.ChangedStandardsQuery({ gameId: "melee", usePathOverrides: false, repoRoot: "/repo", stateDir: "/state", graphDbPath: "/graph.db" }))
        .resolve(LoadStandards, M.SucceededLoadStandards({ payload: payload([record("no-symbol-forgery"), record("typed-access", "typed_access")]) }))
        .expect(HtmlLocator.role("heading", { name: "Standards" })).toExist()
        .expect(HtmlLocator.role("tab", { name: "Editor" })).toHaveAttribute("aria-selected", "true")
        .expect(HtmlLocator.role("button", { name: "New" })).toExist()
        .expect(HtmlLocator.role("heading", { name: "no-symbol-forgery" })).toExist()
        .expect(HtmlLocator.role("list", { name: "Summary" })).toExist()
        .click(HtmlLocator.role("tab", { name: "Rendered" }))
        .emitted(WorkspacePageEvents.RequestedNavigate({ route: { ...route, standardsView: "rendered" } }));
    }));

  it.effect("scene: the rendered view numbers the effective prompt's lines", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(StandardsPageNoDeps, testPageProps({ route: { ...route, standardsView: "rendered" } }));
      s.subscription(queryKey, M.ChangedStandardsQuery({ gameId: "melee", usePathOverrides: false, repoRoot: "/repo", stateDir: "/state", graphDbPath: "/graph.db" }))
        .resolve(LoadStandards, M.SucceededLoadStandards({ payload: payload([record("a")]) }))
        .expect(HtmlLocator.role("button", { name: "Copy XML" })).toExist()
        .expect(Locator.text("b")).toExist();
    }));
});
