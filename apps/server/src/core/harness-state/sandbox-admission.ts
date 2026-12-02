import { readFileSync } from "node:fs";
import { Data, Effect } from "effect";
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";
import type { StateStore } from "../orchestrator-state/index.js";
import type { ResolvedGame } from "../game-registry/resolver.js";
import { gameConfigurationRevision } from "../game-registry/config-revision.js";
import { captureSandboxProvenance, readSandboxProvenance, type SandboxProvenance } from "../game-registry/sandbox-provenance.js";
import { getHarnessStateEffect, type HarnessStateError } from "./state.js";

/** Sandbox work was refused: no harness, no ready validation, or a changed game, configuration or image. */
export class SandboxAdmissionError extends Data.TaggedError("SandboxAdmissionError")<{ readonly message: string }> {}

const refused = (message: string) => new SandboxAdmissionError({ message });

function sameSandbox(a: SandboxProvenance, b: SandboxProvenance): boolean {
  return a.profile === b.profile && a.snapshot_name === b.snapshot_name && a.snapshot_baked_rev === b.snapshot_baked_rev
    && a.workspace_root === b.workspace_root && a.resource_class.cpu === b.resource_class.cpu
    && a.resource_class.memory_gib === b.resource_class.memory_gib && a.resource_class.disk_gib === b.resource_class.disk_gib;
}

/** True when one sandbox_validated boundary points at passed evidence for this game, revision and image. */
function boundaryGrantsAdmission(payloadJson: string, gameId: string, revision: string, selected: SandboxProvenance): boolean {
  try {
    const boundary = JSON.parse(payloadJson);
    const accepted = readSandboxProvenance(boundary.evidence?.sandbox);
    if (!accepted || boundary.evidence.configuration_revision !== revision || !sameSandbox(selected, accepted)) return false;
    if (typeof boundary.evidence?.path !== "string") return false;
    const evidence = JSON.parse(readFileSync(boundary.evidence.path, "utf8"));
    const validated = readSandboxProvenance(evidence.sandbox);
    return evidence.status === "passed" && evidence.game_id === gameId && evidence.configuration_revision === revision
      && validated !== undefined && sameSandbox(selected, validated);
  } catch {
    // Missing or malformed evidence never grants admission.
    return false;
  }
}

/** Boolean readiness cannot authorize a different profile or image than the one proved against the host. */
export const assertSandboxAdmissionEffect = (store: StateStore, input: {
  game?: ResolvedGame; gameId?: string; runId?: string; profile?: string; provenance?: SandboxProvenance;
}): Effect.Effect<SandboxProvenance, SandboxAdmissionError | HarnessStateError | Rejected> => Effect.gen(function* () {
  const selected = input.provenance ?? (yield* fromSync(() => captureSandboxProvenance(input.game, input.profile)));
  const runId = input.runId;
  const runGame = runId
    ? yield* fromSync(() => store.db.query("SELECT game_id FROM runs WHERE id = ?").get(runId) as { game_id: string | null } | null)
    : null;
  const gameId = input.game?.gameId ?? input.gameId ?? runGame?.game_id ?? undefined;
  if (runGame?.game_id && gameId !== runGame.game_id) return yield* refused("Sandbox admission selected game differs from the run");
  const harness = gameId ? yield* getHarnessStateEffect(store.db, gameId) : null;
  if (!gameId || !harness) return yield* refused("Sandbox admission requires an initialized harness");
  const game = input.game;
  if (!game) return yield* refused("Sandbox admission requires resolved game configuration");
  if (harness.readiness.sandbox !== "ready") return yield* refused("Sandbox admission requires successful sandbox validation");
  const revision = yield* fromSync(() => gameConfigurationRevision(game));
  if (revision !== harness.source.configuration_revision) return yield* refused("Sandbox admission configuration changed since accepted Sync");
  const configured = yield* fromSync(() => captureSandboxProvenance(game, selected.profile));
  if (!sameSandbox(selected, configured)) return yield* refused("Sandbox admission image differs from current profile configuration");
  const rows = yield* fromSync(() => store.db.query("SELECT payload_json FROM harness_timeline_entries WHERE game_id = ? AND json_extract(payload_json, '$.outcome') = 'sandbox_validated' ORDER BY id DESC")
    .all(gameId) as Array<{ payload_json: string }>);
  if (rows.some((row) => boundaryGrantsAdmission(row.payload_json, gameId, revision, selected))) return selected;
  return yield* refused(`Sandbox profile ${selected.profile || "default"} image ${selected.snapshot_name} has no successful validation for the current configuration`);
});

export function assertSandboxAdmission(store: StateStore, input: {
  game?: ResolvedGame; gameId?: string; runId?: string; profile?: string; provenance?: SandboxProvenance;
}): SandboxProvenance {
  return runSync(assertSandboxAdmissionEffect(store, input));
}
