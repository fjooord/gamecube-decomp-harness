/** Pure helpers over the active worker claims and their reports, for the agents browser and the epoch detail page. */
import { asArray, asObject, numberValue, text, type Dashboard, type JsonObject, type RunDetails } from "@/lib/format";

export function workerStateKey(record: JsonObject): string {
  return text(record.workerStateId) || text(record.id);
}

function targetFromActiveClaim(claim: JsonObject): JsonObject {
  const target: JsonObject = {};
  const unit = text(claim.unit);
  const symbol = text(claim.symbol);
  const sourcePath = text(claim.sourcePath);
  if (unit) target.unit = unit;
  if (symbol) target.symbol = symbol;
  if (sourcePath) target.sourcePath = sourcePath;
  if (claim.size !== undefined) target.size = claim.size;
  if (claim.fuzzy !== undefined) target.fuzzy = claim.fuzzy;
  return target;
}

export function activeWorkerClaims(dashboard: Dashboard | null, runDetails: RunDetails | null): JsonObject[] {
  const claims: JsonObject[] = [];
  const seen = new Set<string>();
  function addClaim(claim: JsonObject) {
    const key = text(claim.workerStateId) || text(claim.claimId) || `${text(claim.symbol)}-${text(claim.claimedAt)}`;
    if (key && seen.has(key)) return;
    if (key) seen.add(key);
    claims.push(claim);
  }
  for (const claim of (dashboard?.activeFiles || []).map(asObject)) {
    addClaim(claim);
  }
  for (const claim of asArray(runDetails?.targetClaims).map(asObject)) {
    if (text(claim.status) !== "active") continue;
    addClaim(claim);
  }
  return claims;
}

export function mergeActiveWorkerState(claim: JsonObject, report: JsonObject | null): JsonObject {
  const reportTarget = asObject(report?.target);
  const claimTarget = targetFromActiveClaim(claim);
  return {
    ...(report ?? {}),
    activeClaim: claim,
    activeReportLoaded: Boolean(report),
    activity: Object.keys(asObject(report?.activity)).length > 0 ? report?.activity : claim.activity,
    claimId: text(claim.claimId, text(report?.claimId)),
    claimedAt: claim.claimedAt ?? report?.claimedAt ?? report?.createdAt,
    createdAt: text(report?.createdAt, text(claim.claimedAt)),
    fuzzy: claim.fuzzy ?? reportTarget.fuzzy,
    heartbeatAt: claim.heartbeatAt ?? report?.heartbeatAt,
    id: text(report?.id, text(claim.workerStateId)),
    epochId: text(claim.epochId, text(report?.epochId)),
    epochOrdinal: numberValue(claim.epochOrdinal ?? report?.epochOrdinal, NaN),
    lifecycleStatus: text(report?.lifecycleStatus, "running"),
    reason: text(claim.reason, text(report?.reason)),
    sourcePath: text(claim.sourcePath, text(reportTarget.sourcePath)),
    symbol: text(claim.symbol, text(reportTarget.symbol)),
    target: { ...reportTarget, ...claimTarget },
    ttl: claim.ttl ?? report?.ttl,
    unit: text(claim.unit, text(reportTarget.unit)),
    workerId: text(claim.workerId, text(report?.workerId)),
    workerStateId: text(claim.workerStateId, text(report?.workerStateId, text(report?.id))),
    worktreePath: text(claim.worktreePath, text(report?.worktreePath)),
  };
}
