import { Effect, Schema, Stream } from "effect";
import type { Snapshot } from "../../../../engine/view/reader";
import type { AppRoute } from "@/routing";

const SnapshotValue = Schema.declare((value): value is Snapshot =>
  typeof value === "object" && value !== null && "rows" in value && Array.isArray(value.rows) &&
  "builds" in value && Array.isArray(value.builds) && "events" in value && Array.isArray(value.events));

export const JournalState = Schema.Struct({
  range: Schema.String,
  key: Schema.String,
  snapshot: Schema.NullOr(SnapshotValue),
  offline: Schema.Boolean,
});
export type JournalState = typeof JournalState.Type;

const recordedAt = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

export function journalStatus({ snapshot: s, offline }: JournalState) {
  if (offline) return { label: "OFFLINE · reconnecting…", tone: "text-down" };
  if (!s) return { label: "Connecting…", tone: "text-soft" };
  // An open tab can switch to an older viewer that omits the total.
  const workers = s.activeCount == null ? "worker count unavailable"
    : s.activeCount === 1 ? "1 worker" : s.activeCount.toLocaleString() + " workers";
  const when = (verb: string) => s.last ? verb + " " + recordedAt.format(s.last) : "no events";
  if (s.replay) return { label: "REPLAY · " + (s.finished ? when("ended") : workers), tone: "text-soft" };
  if (s.snapshot) return { label: "RECORDING · " + when(s.activeCount === 0 ? "ended" : "recorded"), tone: "text-warn" };
  if (s.lead) {
    const { workers: limit, waiting } = s.lead;
    if (limit === 0) return {
      label: `${s.activeCount ? "DRAINING" : "PAUSED"} · ${s.activeCount} active · ${waiting} waiting`, tone: "text-warn",
    };
    const usage = s.activeCount > limit ? `${s.activeCount} active · limit ${limit}` : `${s.activeCount}/${limit} busy`;
    return { label: `LIVE · ${usage} · ${waiting} waiting`, tone: "text-up" };
  }
  return { label: "LIVE · " + workers, tone: "text-up" };
}

export function journalKey(route: AppRoute) {
  if (route.kind !== "workspace") return "";
  if (route.harnessDetail?.kind === "attempt") return "job=" + encodeURIComponent(route.harnessDetail.id);
  if (route.section === "knowledge" || route.section === "agents") return "section=" + route.section;
  return "";
}

export function mergeJournal(prev: Snapshot | null, next: Snapshot): Snapshot {
  if (prev?.instance !== next.instance) return next;
  const rows = new Map(prev.rows.map(r => [r.id, r]));
  for (const row of next.rows) rows.set(row.id, row);
  return {
    ...next, rows: [...rows.values()], events: prev.events.concat(next.events),
    builds: next.state === "ok" ? [...prev.builds, ...next.builds] : [],
    buildIssues: next.state === "ok" ? [...prev.buildIssues ?? [], ...next.buildIssues ?? []] : [],
    result: next.result === undefined ? prev.result : next.result,
    ...(next.result === undefined && prev.repairGains !== undefined && { repairGains: prev.repairGains }),
  };
}

// Each subscription owns both cursors. A navigation to another trace starts fresh.
export function journalStream(key: string, range: string) {
  let snapshot: Snapshot | null = null;
  const midnight = (now: number) => new Date(now).setHours(0, 0, 0, 0);
  const poll = Effect.tryPromise({
    try: async (signal) => {
      const params = new URLSearchParams(key);
      params.set("range", range);
      params.set("instance", snapshot?.instance ?? "");
      params.set("after", String(snapshot?.cursor ?? 0));
      params.set("build", String(Math.max(snapshot?.builds.at(-1)?.seq ?? 0, snapshot?.buildIssues?.at(-1)?.seq ?? 0)));
      const fetchAt = async (start: number) => {
        params.set("midnight", String(start));
        const response = await fetch("/api?" + params, { signal });
        if (!response.ok) throw new Error("Journal unavailable");
        return Schema.decodeUnknownSync(SnapshotValue)(await response.json());
      };
      const start = midnight(snapshot?.replay || snapshot?.snapshot ? snapshot.now : Date.now());
      let next = await fetchAt(start);
      if (range === "today" && midnight(next.now) !== start) next = await fetchAt(midnight(next.now));
      return next;
    },
    catch: () => "Journal unavailable",
  });
  return Stream.tick("3 seconds").pipe(Stream.mapEffect(() => poll.pipe(
    // Include the response body and local-midnight correction in the deadline.
    // Only a completed poll can advance either cursor.
    Effect.timeout("15 seconds"),
    Effect.map(next => {
      snapshot = mergeJournal(snapshot, next);
      return { snapshot, key, range, offline: false };
    }),
    Effect.catch(() => Effect.succeed({ snapshot, key, range, offline: true })),
  )));
}
