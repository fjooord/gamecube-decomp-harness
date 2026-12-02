import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { gameKnowledgeRoot, knowledgeStorePath } from "../knowledge/paths.js";
import type { KnowledgeStoreHandle } from "./records/index.js";
import {
  STACK_POLICY_REDACTION,
  applyKnowledgePolicy,
  knowledgePolicyActive,
  knowledgePolicyForGame,
  type KnowledgePolicy,
} from "./stack-policy-filter.js";
import {
  knowledgeRecord,
  targetLedger,
  unitView,
  type KnowledgeFact,
  type KnowledgeLink,
  type SubjectIdentity,
  type TargetLedgerEntry,
} from "./views/index.js";
import { Schema } from "effect"

export const V2CardBudget = Schema.Literals(["full", "compact", "minimal"])
export type V2CardBudget = typeof V2CardBudget.Type

const V2TargetSummary = Schema.Struct({
  kind: Schema.mutableKey(Schema.String),
  unit: Schema.mutableKey(Schema.String),
  symbol: Schema.mutableKey(Schema.NullOr(Schema.String)),
  source_path: Schema.mutableKey(Schema.NullOr(Schema.String)),
  identity_status: Schema.mutableKey(Schema.String)
})
type V2TargetSummary = typeof V2TargetSummary.Type

const V2LedgerRun = Schema.Struct({
  final_outcome: Schema.mutableKey(Schema.Literals(["match", "improvement", "no_change", "error"])),
  integration: Schema.mutableKey(Schema.NullOr(Schema.Literals(["integrated", "conflicted"]))),
  submission_count: Schema.mutableKey(Schema.Number),
  best_score: Schema.mutableKey(Schema.Number)
})
type V2LedgerRun = typeof V2LedgerRun.Type

const V2LedgerEntry = Schema.Union([Schema.Struct({ type: Schema.mutableKey(Schema.Literal("event")), kind: Schema.mutableKey(Schema.Literals(["regression", "note"])), cause: Schema.mutableKey(Schema.NullOr(Schema.Literals(["merge_conflict", "upstream_change"]))), summary: Schema.mutableKey(Schema.String), regression: Schema.mutableKey(Schema.optionalKey(Schema.Literal(true))) }), Schema.Struct({ type: Schema.mutableKey(Schema.Literal("submission")), seq: Schema.mutableKey(Schema.Number), description: Schema.mutableKey(Schema.String), score: Schema.mutableKey(Schema.Number), run_outcome: Schema.mutableKey(Schema.Literals(["match", "improvement", "no_change", "error"])), integration: Schema.mutableKey(Schema.NullOr(Schema.Literals(["integrated", "conflicted"]))), conflict_paths: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))) }), Schema.Struct({ type: Schema.mutableKey(Schema.Literal("pull_request")), pr_ref: Schema.mutableKey(Schema.String), outcome: Schema.mutableKey(Schema.Literals(["match", "improvement", "no_change", "error"])), attribution: Schema.mutableKey(Schema.Literals(["target", "unit"])), summary: Schema.mutableKey(Schema.String) })])
type V2LedgerEntry = typeof V2LedgerEntry.Type

const V2TargetStatus = Schema.Struct({
  match_pct: Schema.mutableKey(Schema.Number),
  linked: Schema.mutableKey(Schema.Boolean),
  size: Schema.mutableKey(Schema.NullOr(Schema.Number))
})
type V2TargetStatus = typeof V2TargetStatus.Type

const V2FactSummary = Schema.Struct({
  value: Schema.mutableKey(Schema.String),
  rationale: Schema.mutableKey(Schema.String),
  confidence: Schema.mutableKey(Schema.Number),
  evidence: Schema.mutableKey(Schema.optionalKey(Schema.Struct({ kind: Schema.mutableKey(Schema.String), locator: Schema.mutableKey(Schema.String), why: Schema.mutableKey(Schema.String) })))
})
type V2FactSummary = typeof V2FactSummary.Type

const V2LinkedFactSummary = Schema.Struct({
  type: Schema.mutableKey(Schema.String),
  value: Schema.mutableKey(Schema.String),
  confidence: Schema.mutableKey(Schema.Number)
})
type V2LinkedFactSummary = typeof V2LinkedFactSummary.Type

const V2TargetLinkSubject = Schema.Struct({
  kind: Schema.mutableKey(Schema.String),
  stable_key: Schema.mutableKey(Schema.String),
  symbol: Schema.mutableKey(Schema.NullOr(Schema.String))
})
type V2TargetLinkSubject = typeof V2TargetLinkSubject.Type

const V2EntityLinkSubject = Schema.Struct({
  kind: Schema.mutableKey(Schema.String),
  locator: Schema.mutableKey(Schema.String)
})
type V2EntityLinkSubject = typeof V2EntityLinkSubject.Type

const V2LinkSummary = Schema.Struct({
  role: Schema.mutableKey(Schema.String),
  why: Schema.mutableKey(Schema.String),
  direction: Schema.mutableKey(Schema.Literals(["outgoing", "incoming"])),
  other: Schema.mutableKey(Schema.Union([V2TargetLinkSubject, V2EntityLinkSubject])),
  facts: Schema.mutableKey(Schema.mutable(Schema.Array(V2LinkedFactSummary)))
})
type V2LinkSummary = typeof V2LinkSummary.Type

const V2CardLedger = Schema.Struct({
  /** Latest merge context is mandatory even when ordinary history is trimmed. */
  recovery: Schema.mutableKey(Schema.optionalKey(Schema.Struct({ cause: Schema.mutableKey(Schema.Literals(["merge_conflict", "upstream_change"])), summary: Schema.mutableKey(Schema.String), refs: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ refKind: Schema.mutableKey(Schema.String), refId: Schema.mutableKey(Schema.String) })))) }))),
  regression_count: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  runs: Schema.mutableKey(Schema.mutable(Schema.Array(V2LedgerRun))),
  entries: Schema.mutableKey(Schema.mutable(Schema.Array(V2LedgerEntry)))
})
type V2CardLedger = typeof V2CardLedger.Type

// TODO(port:S-STRUCT) V2CardFacts stays a TypeScript type: it uses the generic type `Partial<Record<string, V2FactSummary>>`.
interface V2CardFacts {
  naming_note: string;
  by_type: Partial<Record<string, V2FactSummary>>;
}

const V2PriorRun = Schema.Struct({
  outcome: Schema.mutableKey(Schema.Literals(["match", "improvement", "no_change", "error"])),
  integration: Schema.mutableKey(Schema.NullOr(Schema.Literals(["integrated", "conflicted"]))),
  baseline_score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  best_score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  closed_at: Schema.mutableKey(Schema.String),
  summary: Schema.mutableKey(Schema.String),
  observations: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ observation: Schema.mutableKey(Schema.String), reusable_when: Schema.mutableKey(Schema.String) })))),
  unresolved_diagnosis: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
type V2PriorRun = typeof V2PriorRun.Type

const V2AcceptedPr = Schema.Struct({
  pr_ref: Schema.mutableKey(Schema.String),
  attribution: Schema.mutableKey(Schema.Literals(["target", "unit"])),
  summary: Schema.mutableKey(Schema.String),
  locator: Schema.mutableKey(Schema.String)
})
type V2AcceptedPr = typeof V2AcceptedPr.Type

// TODO(port:S-STRUCT) V2TargetCard stays a TypeScript type: it uses V2CardFacts, which stays a TypeScript type.
export interface V2TargetCard {
  stable_key: string;
  target: V2TargetSummary;
  context_budget: V2CardBudget;
  /** Present only for stop_at_frame games: banned stack tactics were redacted from this card. */
  stack_policy_note?: string;
  /** Present only while the game's steering gate is not off: steering recommendations are labelled as probes. */
  steering_policy_note?: string;
  ledger: V2CardLedger;
  status: V2TargetStatus | null;
  facts: V2CardFacts;
  links: V2LinkSummary[];
  prior_runs: V2PriorRun[];
  accepted_prs: V2AcceptedPr[];
}

const TargetRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  kind: Schema.mutableKey(Schema.String),
  unit: Schema.mutableKey(Schema.String),
  symbol: Schema.mutableKey(Schema.NullOr(Schema.String)),
  unit_entity_id: Schema.mutableKey(Schema.String),
  identity_status: Schema.mutableKey(Schema.String)
})
type TargetRow = typeof TargetRow.Type

const TargetStatusRow = Schema.Struct({
  match_pct: Schema.mutableKey(Schema.Number),
  linked: Schema.mutableKey(Schema.Union([Schema.Number, Schema.Boolean])),
  size: Schema.mutableKey(Schema.NullOr(Schema.Number))
})
type TargetStatusRow = typeof TargetStatusRow.Type

const CARD_NAMING_NOTE =
  "The target.symbol column is the only name a worker may write into source. inferred_name facts are guesses, not canonical names.";

const BUDGET_CAPS: Record<V2CardBudget, { ledgerEntries: number; links: number; linkedFacts: number; priorRuns: number; acceptedPrs: number; chars: number }> = {
  full: { ledgerEntries: 20, links: 8, linkedFacts: 3, priorRuns: 3, acceptedPrs: 3, chars: 8_000 },
  compact: { ledgerEntries: 8, links: 4, linkedFacts: 1, priorRuns: 2, acceptedPrs: 2, chars: 4_000 },
  minimal: { ledgerEntries: 3, links: 2, linkedFacts: 0, priorRuns: 1, acceptedPrs: 1, chars: 1_500 },
};

// TODO(port:S-ALIAS) V2TargetCardOptions stays a TypeScript type: it uses the generic type `Partial<KnowledgePolicy>`.
/**
 * `stackFramePolicy: stop_at_frame` redacts banned stack-frame tactics from
 * every narrative field; a steering gate other than `off` labels steering
 * recommendations as diagnostic probes.
 */
export type V2TargetCardOptions = Partial<KnowledgePolicy>;

export function buildV2TargetCard(
  store: KnowledgeStoreHandle,
  stableKey: string,
  budget: V2CardBudget,
  options: V2TargetCardOptions = {},
): V2TargetCard | null {
  const target = store.db.query<TargetRow, [string]>(
    "SELECT * FROM target WHERE stable_key = ? AND identity_status = 'current'",
  ).get(stableKey);
  if (!target) return null;

  const unit = unitView(store).find((row) => row.unit.id === target.unit_entity_id);
  if (!unit) return null;

  const ledgerRows = targetLedger(store, target.id);
  const record = knowledgeRecord(store, { targetId: target.id });
  const priorRuns = buildPriorRuns(store, target.id, budget);
  const acceptedPrs = buildAcceptedPrs(store, target.id, target.unit_entity_id, budget);
  if (ledgerRows.length === 0 && Object.keys(record.facts).length === 0 && priorRuns.length === 0 && acceptedPrs.length === 0) return null;

  const statusRow = store.db.query<TargetStatusRow, [string]>(
    "SELECT match_pct, linked, size FROM target_status WHERE target_id = ?",
  ).get(target.id);
  const status = statusRow
    ? { match_pct: statusRow.match_pct, linked: Boolean(statusRow.linked), size: statusRow.size }
    : null;

  let card: V2TargetCard = {
    stable_key: stableKey,
    target: {
      kind: target.kind,
      unit: target.unit,
      symbol: target.symbol,
      source_path: unit.unit.locator,
      identity_status: target.identity_status,
    },
    context_budget: budget,
    ledger: buildLedger(ledgerRows, budget),
    status,
    facts: {
      naming_note: CARD_NAMING_NOTE,
      by_type: buildFactMap(record),
    },
    links: buildLinks(store, record.links, budget),
    prior_runs: priorRuns,
    accepted_prs: acceptedPrs,
  };
  if (knowledgePolicyActive(options)) card = applyCardPolicies(card, options);
  enforceCharacterBudget(card, BUDGET_CAPS[budget].chars);
  return card;
}

/**
 * Apply the game's knowledge policies to every narrative field (stack
 * redaction, then steering relabel) and drop accepted PRs and observations
 * that carried nothing but a redaction. The notes sit after `context_budget`.
 */
function applyCardPolicies(card: V2TargetCard, policy: Partial<KnowledgePolicy>): V2TargetCard {
  const { stack_policy_note, stack_policy_redactions: _redactions, steering_policy_note, steering_policy_relabels: _relabels, ...rest } = applyKnowledgePolicy(policy, card);
  const { stable_key, target, context_budget, ...body } = rest;
  const value: V2TargetCard = {
    stable_key,
    target,
    context_budget,
    ...(stack_policy_note ? { stack_policy_note } : {}),
    ...(steering_policy_note ? { steering_policy_note } : {}),
    ...body,
  };
  const onlyRedaction = (text: string) => text.split(STACK_POLICY_REDACTION).join("").replace(/[\s.,;:…-]+/g, "") === "";
  value.accepted_prs = value.accepted_prs.filter((pr) => !onlyRedaction(pr.summary));
  for (const run of value.prior_runs) {
    run.observations = run.observations.filter((observation) => !onlyRedaction(observation.observation));
  }
  return value;
}

export function targetKnowledgeCardV2Xml(card: V2TargetCard): string {
  return [
    `    <target_knowledge context_budget="${card.context_budget}">`,
    "        <details_json>",
    "```json",
    JSON.stringify(card, null, 2),
    "```",
    "        </details_json>",
    "    </target_knowledge>",
  ].join("\n");
}

export function loadV2TargetCard(options: {
  gameId?: string;
  unit: string;
  symbol?: string | null;
  budget: V2CardBudget;
}): V2TargetCard | null {
  if (!options.unit) return null;
  const stableKey = options.symbol ? `${options.unit}:${options.symbol}` : options.unit;
  const dbPath = knowledgeStorePath(gameKnowledgeRoot(options.gameId ?? "melee"));
  if (!existsSync(dbPath)) return null;

  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    return buildV2TargetCard({ db }, stableKey, options.budget, knowledgePolicyForGame(options.gameId ?? "melee"));
  } catch {
    return null;
  } finally {
    if (db) db.close();
  }
}

function buildLedger(entries: TargetLedgerEntry[], budget: V2CardBudget): V2CardLedger {
  const cappedEntries = entries.slice(0, BUDGET_CAPS[budget].ledgerEntries).map(toLedgerEntry);
  const regressionCount = entries.filter((entry) => entry.type === "event" && entry.isRegression).length;
  const ledger: V2CardLedger = {
    ...(regressionCount > 0 ? { regression_count: regressionCount } : {}),
    runs: summarizeRuns(entries),
    entries: cappedEntries,
  };
  const recovery = entries.find((entry) => entry.type === "event" && entry.id.startsWith("boundary-recovery-"))
    ?? entries.find((entry) => entry.type === "event" && entry.cause !== null);
  if (recovery?.type === "event" && recovery.cause) {
    ledger.recovery = { cause: recovery.cause, summary: recovery.summary, refs: recovery.refs };
  }
  return ledger;
}

function summarizeRuns(entries: TargetLedgerEntry[]): V2LedgerRun[] {
  const runs = new Map<string, V2LedgerRun>();
  for (const entry of entries) {
    if (entry.type !== "submission") continue;
    const existing = runs.get(entry.workerRun.id);
    if (existing) {
      existing.submission_count += 1;
      if (entry.score > existing.best_score) existing.best_score = entry.score;
      continue;
    }
    runs.set(entry.workerRun.id, {
      final_outcome: entry.workerRun.finalOutcome,
      integration: entry.workerRun.integration,
      submission_count: 1,
      best_score: entry.score,
    });
  }
  return [...runs.values()];
}

function toLedgerEntry(entry: TargetLedgerEntry): V2LedgerEntry {
  if (entry.type === "event") {
    return {
      type: "event",
      kind: entry.kind,
      cause: entry.cause,
      summary: entry.summary,
      ...(entry.isRegression ? { regression: true } : {}),
    };
  }
  if (entry.type === "submission") {
    return {
      type: "submission",
      seq: entry.seq,
      description: truncate(entry.description, 400),
      score: entry.score,
      run_outcome: entry.workerRun.finalOutcome,
      integration: entry.workerRun.integration,
      ...(entry.workerRun.integration === "conflicted"
        ? { conflict_paths: entry.workerRun.integrationDetail?.conflict_paths.slice(0, 10) ?? [] }
        : {}),
    };
  }
  return {
    type: "pull_request",
    pr_ref: entry.prRef,
    outcome: entry.outcome,
    attribution: entry.attribution,
    summary: entry.summary,
  };
}

function buildFactMap(record: ReturnType<typeof knowledgeRecord>): Partial<Record<string, V2FactSummary>> {
  const byType: Partial<Record<string, V2FactSummary>> = {};
  for (const [type, fact] of Object.entries(record.facts)) {
    if (!fact) continue;
    const evidence = bestEvidence(fact);
    byType[type] = {
      value: formatFactValue(fact.type, fact.value, fact.confidence),
      rationale: fact.rationale,
      confidence: fact.confidence,
      ...(evidence ? { evidence } : {}),
    };
  }
  return byType;
}

function bestEvidence(fact: KnowledgeFact): V2FactSummary["evidence"] | undefined {
  const evidence = [...fact.evidence].sort((a, b) => {
    const preferred = (kind: string) => kind === "attempt" || kind === "pr" ? 1 : 0;
    return preferred(b.kind) - preferred(a.kind)
      || b.capturedAt.localeCompare(a.capturedAt)
      || a.id.localeCompare(b.id);
  })[0];
  return evidence && { kind: evidence.kind, locator: evidence.locator, why: truncate(evidence.why, 200) };
}

// TODO(port:S-STRUCT) PriorRunRow stays a TypeScript type: it uses `V2PriorRun["outcome"]`, which has no exact Schema.
interface PriorRunRow {
  id: string;
  baseline: string;
  final_outcome: V2PriorRun["outcome"];
  integration: V2PriorRun["integration"];
  closed_at: string;
  summary: string | null;
  notable_observations: string | null;
  best_score: number | null;
}

function buildPriorRuns(store: KnowledgeStoreHandle, targetId: string, budget: V2CardBudget): V2PriorRun[] {
  const rows = store.db.query<PriorRunRow, [string, number]>(`
    SELECT w.id, w.baseline, w.final_outcome, w.integration, w.closed_at,
      n.summary, n.notable_observations, MAX(s.score) AS best_score
    FROM worker_run w
    LEFT JOIN submission s ON s.worker_run_id = w.id
    LEFT JOIN run_narrative n ON n.worker_run_id = w.id
    WHERE w.target_id = ?
    GROUP BY w.id
    ORDER BY w.closed_at DESC, w.id DESC
    LIMIT ?
  `).all(targetId, BUDGET_CAPS[budget].priorRuns);
  return rows.map((row, index) => {
    const summary = truncate(row.summary ?? "", 600);
    return {
      outcome: row.final_outcome,
      integration: row.integration,
      baseline_score: baselineScore(row.baseline),
      best_score: row.best_score,
      closed_at: row.closed_at,
      summary,
      observations: parseObservations(row.notable_observations).slice(0, 2),
      ...(index === 0 && row.final_outcome !== "match" && summary
        ? { unresolved_diagnosis: truncate(summary, 400) }
        : {}),
    };
  });
}

function baselineScore(value: string): number | null {
  try {
    const score = (JSON.parse(value) as { score?: unknown }).score;
    return typeof score === "number" && Number.isFinite(score) ? score : null;
  } catch {
    return null;
  }
}

function parseObservations(value: string | null): V2PriorRun["observations"] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const row = item as Record<string, unknown>;
      if (typeof row.observation !== "string" || typeof row.reusable_when !== "string") return [];
      return [{ observation: truncate(row.observation, 300), reusable_when: truncate(row.reusable_when, 300) }];
    });
  } catch {
    return [];
  }
}

const AcceptedPrRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  pr_ref: Schema.mutableKey(Schema.String),
  summary: Schema.mutableKey(Schema.String),
  attribution: Schema.mutableKey(Schema.Literals(["target", "unit"]))
})
type AcceptedPrRow = typeof AcceptedPrRow.Type

function buildAcceptedPrs(
  store: KnowledgeStoreHandle,
  targetId: string,
  unitEntityId: string,
  budget: V2CardBudget,
): V2AcceptedPr[] {
  return store.db.query<AcceptedPrRow, [string, string, string, number]>(`
    SELECT id, pr_ref, summary,
      CASE WHEN target_id = ? THEN 'target' ELSE 'unit' END AS attribution
    FROM pull_request
    WHERE outcome = 'match' AND (target_id = ? OR entity_id = ?)
    ORDER BY merged_at DESC, id DESC
    LIMIT ?
  `).all(targetId, targetId, unitEntityId, BUDGET_CAPS[budget].acceptedPrs).map((row) => ({
    pr_ref: row.pr_ref,
    attribution: row.attribution,
    summary: truncate(row.summary, 300),
    locator: `pr://${row.id}`,
  }));
}

// Trimming order reflects what a worker needs most: the target's own run
// history (prior_runs, per-submission approaches) outranks semantic fact
// prose, which outranks links and accepted-PR summaries. Long fact
// rationales go first; ledger entries are kept down to a floor of three.
const LEDGER_ENTRY_FLOOR = 3;

function enforceCharacterBudget(card: V2TargetCard, limit: number): void {
  const size = () => targetKnowledgeCardV2Xml(card).length;
  if (size() <= limit) return;
  // 1. Fact rationales are the least useful text for a worker; drop them first.
  for (const fact of Object.values(card.facts.by_type)) {
    if (fact) fact.rationale = "";
  }
  if (size() <= limit) return;
  // 2. Cap fact values; a worker needs the claim, not the essay.
  for (const fact of Object.values(card.facts.by_type)) {
    if (fact) fact.value = truncate(fact.value, 350);
  }
  if (size() <= limit) return;
  // 3. Secondary history: mechanical PR/event ledger rows (accepted_prs and
  //    regression_count already summarize them), extra ledger entries, link
  //    facts, extra PRs, extra observations.
  card.ledger.entries = card.ledger.entries.filter((entry) => entry.type === "submission");
  if (size() <= limit) return;
  card.ledger.entries = card.ledger.entries.slice(0, 6);
  card.ledger.runs = card.ledger.runs.slice(0, 6);
  if (size() <= limit) return;
  for (const link of card.links) link.facts = [];
  if (size() <= limit) return;
  card.accepted_prs = card.accepted_prs.slice(0, 1);
  if (size() <= limit) return;
  for (const run of card.prior_runs) run.observations = run.observations.slice(0, 1);
  if (size() <= limit) return;
  for (const entry of card.ledger.entries) {
    if (entry.type === "submission") entry.description = truncate(entry.description, 200);
  }

  // 4. Pop lowest-value collections first; keep a floor of ledger entries.
  while (size() > limit && card.links.length > 0) card.links.pop();
  while (size() > limit && card.ledger.entries.length > LEDGER_ENTRY_FLOOR) card.ledger.entries.pop();
  while (size() > limit && card.ledger.runs.length > LEDGER_ENTRY_FLOOR) card.ledger.runs.pop();
  while (size() > limit && card.accepted_prs.length > 0) card.accepted_prs.pop();
  while (size() > limit && Object.keys(card.facts.by_type).length > 0) {
    delete card.facts.by_type[Object.keys(card.facts.by_type).at(-1)!];
  }
  while (size() > limit && card.prior_runs.length > 1) card.prior_runs.pop();
  while (size() > limit && card.ledger.entries.length > 0) card.ledger.entries.pop();
  while (size() > limit && card.ledger.runs.length > 0) card.ledger.runs.pop();
  const first = card.prior_runs[0];
  if (first && size() > limit) {
    first.observations = [];
    first.summary = truncate(first.summary, 200);
    if (first.unresolved_diagnosis) first.unresolved_diagnosis = truncate(first.unresolved_diagnosis, 200);
  }
  if (size() > limit) card.facts.naming_note = truncate(card.facts.naming_note, 80);
  // Identity fields (stable_key, unit, symbol, source_path) are never truncated:
  // a shortened key is a wrong key. Trim narrative text instead.
  if (first && size() > limit) {
    first.summary = truncate(first.summary, 80);
    if (first.unresolved_diagnosis) first.unresolved_diagnosis = truncate(first.unresolved_diagnosis, 80);
  }
}

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, Math.max(0, limit - 1))}…`;
}

function buildLinks(
  store: KnowledgeStoreHandle,
  links: KnowledgeLink[],
  budget: V2CardBudget,
): V2LinkSummary[] {
  const caps = BUDGET_CAPS[budget];
  return links.slice(0, caps.links).map((link) => ({
    role: link.role,
    why: link.why,
    direction: link.direction,
    other: toOtherSubject(link.other),
    facts: caps.linkedFacts > 0 ? linkedFacts(store, link, caps.linkedFacts) : [],
  }));
}

function linkedFacts(
  store: KnowledgeStoreHandle,
  link: KnowledgeLink,
  limit: number,
): V2LinkedFactSummary[] {
  const linkedRecord = link.other.subjectKind === "target"
    ? knowledgeRecord(store, { targetId: link.other.id })
    : knowledgeRecord(store, { entityId: link.other.id });
  return Object.values(linkedRecord.facts)
    .filter((fact): fact is KnowledgeFact => fact !== undefined)
    .slice(0, limit)
    .map((fact) => ({
      type: fact.type,
      value: formatFactValue(fact.type, fact.value, fact.confidence),
      confidence: fact.confidence,
    }));
}

function toOtherSubject(subject: SubjectIdentity): V2TargetLinkSubject | V2EntityLinkSubject {
  if (subject.subjectKind === "target") {
    return {
      kind: subject.kind,
      stable_key: subject.stableKey,
      symbol: subject.symbol,
    };
  }
  return {
    kind: subject.kind,
    locator: subject.locator,
  };
}

function formatFactValue(type: string, value: string, confidence: number): string {
  if (type === "inferred_name") return `guess: ${value} (confidence ${confidence})`;
  return value;
}
