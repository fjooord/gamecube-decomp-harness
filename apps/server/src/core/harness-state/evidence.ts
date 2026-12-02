import type { JsonObject } from "./events.js";

// TODO(port:S-ALIAS) DeferredSavePointEvidence stays a TypeScript type: it uses the imported type JsonObject.
export type DeferredSavePointEvidence =
  | {
      status: "recorded";
      savePointId: string;
      commitSha: string;
      triggerKind: string;
      headlineScore?: number | null;
      artifactPaths?: string[];
      payload?: JsonObject;
    }
  | {
      status: "failed";
      triggerKind: string;
      sourceKind: string;
      sourceId: string;
      message: string;
    };
