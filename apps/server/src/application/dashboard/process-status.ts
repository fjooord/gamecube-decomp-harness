import type { OperationRecord } from "@server/application/dashboard/operation-state";
import type { ManagedProcessController } from "@server/infrastructure/process-control/managed-process-controller";
import type { ResolvedGame } from "@server/core/game-registry";
import { Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type

export interface ProcessStatusService {
  processStatus: (stateDir?: string, game?: ResolvedGame | null) => JsonObject;
}

export interface ProcessStatusServiceDeps {
  defaultStateDir: string;
  getOperationSnapshot: () => OperationRecord | null;
  processController: ManagedProcessController;
}

export function createProcessStatusService(deps: ProcessStatusServiceDeps): ProcessStatusService {
  function processStatus(stateDir = deps.defaultStateDir, game: ResolvedGame | null = null): JsonObject {
    return deps.processController.status({
      operation: deps.getOperationSnapshot() as unknown as JsonObject | null,
      game,
      stateDir,
    });
  }

  return { processStatus };
}
