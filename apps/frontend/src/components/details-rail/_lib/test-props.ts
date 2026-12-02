/** Props for the tests of the rail and the workspace pages: an idle game with no dashboard yet. */
import type { FormState } from "@/lib/format";
import { DEFAULT_GRAIN_SETTINGS } from "@/lib/styleSettings";
import { deriveHarnessView } from "@/pages/workspace/_lib/model";
import type { DetailsRailProps, WorkspacePageProps } from "@/pages/workspace/_lib/page";
import type { HarnessView } from "@/pages/workspace/_lib/types";
import type { AppRoute } from "@/routing";

export const testForm: FormState = {
  gameId: "melee",
  usePathOverrides: false,
  repoRoot: "/repo",
  stateDir: "/state",
  graphDbPath: "/graph.db",
  processName: "melee-live",
  maxWorkers: 1,
  agentTimeoutSeconds: 3600,
  goalValue: 100,
  provider: "codex-lb",
  model: "gpt-5.6-sol",
  sandboxProfile: "2-core",
  thinkingLevel: "medium",
  syncIngestConcurrency: 16,
  syncProvider: "codex-lb",
  syncModel: "gpt-5.6-sol",
  syncThinking: "medium",
};

export const testView = (overrides: Partial<HarnessView> = {}): HarnessView => ({
  ...deriveHarnessView(null, null, testForm),
  ...overrides,
});

export const testPageProps = (overrides: Partial<WorkspacePageProps> = {}): WorkspacePageProps => ({
  route: { kind: "workspace", section: "overview", gameId: "melee" } satisfies AppRoute,
  form: testForm,
  config: null,
  dashboard: null,
  view: testView(),
  busy: false,
  grainSettings: DEFAULT_GRAIN_SETTINGS,
  improvedMode: "confirmed",
  improvedPage: 0,
  workMode: "active",
  runDetails: null,
  loadingRunDetails: false,
  ...overrides,
});

export const testRailProps = (overrides: Partial<DetailsRailProps> = {}): DetailsRailProps => ({
  ...testPageProps(),
  collapsed: false,
  tabRequest: null,
  ...overrides,
});
