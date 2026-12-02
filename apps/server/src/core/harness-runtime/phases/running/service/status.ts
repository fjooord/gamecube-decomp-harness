import { gameToSummary } from "@server/core/game-registry";
import { openState, statusSnapshot } from "@server/core/harness-runtime/run-state";
import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";

// TODO(port:A-FN): status: convertible: no await or throw in try, no runner in reach, no returned Promise
export async function status(globals: GlobalArgs): Promise<void> {
  const store = openState(globals.stateDir);
  try {
    const snapshot = statusSnapshot(store);
    const game = globals.game ? gameToSummary(globals.game) : undefined;
    console.log(JSON.stringify(game ? { game, gameWarnings: globals.game?.warnings ?? [], ...snapshot } : snapshot, null, 2));
  } finally {
    store.db.close();
  }
}
