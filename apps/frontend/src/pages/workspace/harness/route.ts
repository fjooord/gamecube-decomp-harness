import { workspaceRoute } from "@/pages/workspace/_lib/page";
import type { AppRoute, HarnessDetail, HarnessSubPage } from "@/routing";

/** The route to a harness view of the current game (React: nav.goToHarness(sub, detail)). An absent part is left out. */
export const harnessRoute = (route: AppRoute, sub?: HarnessSubPage, detail?: HarnessDetail | null): AppRoute => {
  const gameId = workspaceRoute(route).gameId;
  return {
    kind: "workspace",
    section: "harness",
    ...(sub ? { harnessSub: sub } : {}),
    ...(detail ? { harnessDetail: detail } : {}),
    ...(gameId ? { gameId } : {}),
  };
};
