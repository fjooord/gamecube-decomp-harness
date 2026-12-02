import { afterAll, beforeAll } from "bun:test";
import { envPatches } from "@server/core/agent-catalog/test-env.test-support";
import { UNIT_REPORT_PLACEMENT_ENV } from "./unit-report-summary.js";

/**
 * For test files whose fake workspaces serve whole objdiff reports and
 * symbols.txt over `exec`: opt the file into the explicit host report
 * placement (production defaults to the sandbox), restoring it afterwards.
 */
export function useHostReportPlacement(): void {
  const env = envPatches();
  beforeAll(() => {
    env.set({ [UNIT_REPORT_PLACEMENT_ENV]: "host" });
  });
  afterAll(() => {
    env.restore();
  });
}
