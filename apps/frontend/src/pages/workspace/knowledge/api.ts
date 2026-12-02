import { Data, Effect } from "effect";

const API_ROOT = "/api/knowledge/v2";

export type SubjectIdentity =
  | {
      subjectKind: "target";
      id: string;
      kind: string;
      stableKey: string;
      unit: string;
      symbol: string | null;
      address: string | null;
      identityStatus: string;
    }
  | {
      subjectKind: "entity";
      id: string;
      kind: string;
      locator: string;
      identityStatus: string;
    };

export interface KnowledgeUnitTarget {
  target_id: string;
  stable_key: string;
  kind: string;
  symbol: string | null;
  address: string | null;
  match_pct: number | null;
  linked: boolean;
  fact_count: number;
  fact_types: string[];
  has_inferred_name: boolean;
  indexed_at: string | null;
}

export interface KnowledgeUnitTargets {
  unit: string;
  unit_entity: { id: string; locator: string; fact_count: number } | null;
  targets: KnowledgeUnitTarget[];
}

export interface KnowledgeEntity {
  id: string;
  kind: string;
  locator: string;
  identity_status: string;
  fact_count: number;
  link_count: number;
}

export interface KnowledgeSearchHit {
  subject: SubjectIdentity;
  fact_type?: string;
  snippet: string;
}

export interface KnowledgeEvidence {
  id: string;
  kind: string;
  locator: string;
  digest: string | null;
  why: string;
  captured_at: string;
}

export interface KnowledgeFact {
  id: string;
  value: string;
  rationale: string;
  confidence: number;
  updated_at: string;
  evidence: KnowledgeEvidence[];
}

interface KnowledgeLink {
  id: string;
  direction: "incoming" | "outgoing";
  role: string;
  why: string;
  kind: string;
  locator: string;
  other: SubjectIdentity;
}

type TargetLedgerEntry =
  | { type: "submission"; timestamp: string; id: string; seq: number; description: string; hypothesis: string | null; score: number; runtimeRef: string | null; workerRun: Record<string, unknown>; isRegression: false }
  | { type: "pull_request"; timestamp: string; id: string; prRef: string; summary: string; outcome: string; attribution: "target" | "unit"; isRegression: false }
  | { type: "event"; timestamp: string; id: string; kind: string; cause: string | null; summary: string; refs: Array<{ refKind: string; refId: string }>; isRegression: boolean };

export interface KnowledgeRecordResponse {
  subject: SubjectIdentity;
  facts: Record<string, KnowledgeFact>;
  links: KnowledgeLink[];
  ledger: { entries: TargetLedgerEntry[]; total_count: number };
  target_status: Record<string, unknown> | null;
  indexed_at: string | null;
}

export type KnowledgeRecordSubject =
  | { target_stable_key: string }
  | { entity_locator: string };

/** A knowledge API request failed: the server's `error` text, else its status text, or why the request did not complete. */
export class KnowledgeApiError extends Data.TaggedError("KnowledgeApiError")<{ readonly message: string }> {}

const reason = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

const get = <T>(path: string, game?: string, query?: Record<string, string | number | undefined>): Effect.Effect<T, KnowledgeApiError> =>
  Effect.gen(function* () {
    const params = new URLSearchParams();
    if (game?.trim()) params.set("game", game.trim());
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) params.set(key, String(value));
    }
    const suffix = params.size > 0 ? `?${params}` : "";
    const response = yield* Effect.tryPromise({
      try: () => fetch(`${API_ROOT}${path}${suffix}`),
      catch: (cause) => new KnowledgeApiError({ message: reason(cause) }),
    });
    const data = yield* Effect.tryPromise({
      try: () => response.json() as Promise<T & { error?: string }>,
      catch: (cause) => new KnowledgeApiError({ message: reason(cause) }),
    });
    if (!response.ok) return yield* new KnowledgeApiError({ message: data.error ?? response.statusText });
    return data;
  });

export const fetchKnowledgeUnitTargets = (unit: string, game?: string): Effect.Effect<KnowledgeUnitTargets, KnowledgeApiError> =>
  get<KnowledgeUnitTargets>(`/units/${encodeURIComponent(unit)}/targets`, game);

export const fetchKnowledgeEntities = (
  kind: "game_concept" | "pattern" | "translation_unit" | "struct" | "struct_field" | "parameter",
  game?: string,
  options: { q?: string; limit?: number } = {},
): Effect.Effect<{ entities: KnowledgeEntity[] }, KnowledgeApiError> => get<{ entities: KnowledgeEntity[] }>("/entities", game, { kind, ...options });

export const fetchKnowledgeSearch = (q: string, game?: string, limit = 100): Effect.Effect<{ hits: KnowledgeSearchHit[] }, KnowledgeApiError> =>
  get<{ hits: KnowledgeSearchHit[] }>("/search", game, { q, limit });

export const fetchKnowledgeRecord = (game: string | undefined, subject: KnowledgeRecordSubject): Effect.Effect<KnowledgeRecordResponse, KnowledgeApiError> =>
  get<KnowledgeRecordResponse>("/record", game, subject);
