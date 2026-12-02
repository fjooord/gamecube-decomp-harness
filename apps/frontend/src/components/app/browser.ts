/**
 * The browser sources the App listens to, as services: the dashboard event
 * stream of the selected game, the history's back and forward moves, and the
 * dev server's reload signal. Each Layer is the one place that touches
 * EventSource or window for its source, so a test can swap it.
 */
import { Context, Effect, Layer, Queue, Stream } from "effect";
import { dashboardParams, fetchJsonEffect } from "@/lib/api";
import type { Dashboard, FormState } from "@/lib/api-types";
import { routeFromUrl, saveRoute, type AppRoute } from "@/routing";

/** The dashboard query of the run form: the selected game, or its custom paths. */
export type DashboardQuery = Pick<FormState, "gameId" | "usePathOverrides" | "repoRoot" | "stateDir" | "graphDbPath">;

/** The URL search of a dashboard query (stable, so it can key a Subscription). */
export const dashboardQueryString = (query: DashboardQuery): string => dashboardParams(query).toString();

/** The elapsed-time tick the stream sends between full snapshots. */
export interface DashboardTick {
  readonly elapsedMs?: number;
  readonly lastWorkerStateAgeMs?: number | null;
}

export type DashboardStreamEvent =
  | { readonly _tag: "Snapshot"; readonly dashboard: Dashboard }
  | { readonly _tag: "Tick"; readonly tick: DashboardTick }
  | { readonly _tag: "Failure"; readonly reason: string };

const parse = <A>(data: string, make: (value: A) => DashboardStreamEvent): DashboardStreamEvent => {
  try {
    return make(JSON.parse(data) as A);
  } catch (error) {
    return { _tag: "Failure", reason: error instanceof Error ? error.message : String(error) };
  }
};

/** Fetch one dashboard snapshot (the manual refresh, and the poll where EventSource is missing). */
export const fetchDashboardEffect = (search: string) => fetchJsonEffect<Dashboard>(`/api/dashboard?${search}`);

export class DashboardEvents extends Context.Service<DashboardEvents, {
  /** The snapshots, ticks and failures of /api/dashboard/events for one query, while the stream runs. */
  readonly events: (search: string, intervalMs: number) => Stream.Stream<DashboardStreamEvent>;
}>()("app/DashboardEvents") {
  static readonly layerBrowser = Layer.sync(this, () => ({
    events: (search, intervalMs) =>
      typeof EventSource === "undefined"
        ? Stream.tick(`${Math.max(500, intervalMs)} millis`).pipe(
          Stream.mapEffect(() =>
            fetchDashboardEffect(search).pipe(
              Effect.match({
                onSuccess: (dashboard): DashboardStreamEvent => ({ _tag: "Snapshot", dashboard }),
                onFailure: (error): DashboardStreamEvent => ({ _tag: "Failure", reason: "message" in error ? String(error.message) : String(error) }),
              }),
            )),
        )
        : Stream.callback<DashboardStreamEvent>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const source = new EventSource(`/api/dashboard/events?${search}`);
              source.addEventListener("dashboard", (event) =>
                Queue.offerUnsafe(queue, parse<Dashboard>(event.data, (dashboard) => ({ _tag: "Snapshot", dashboard }))));
              source.addEventListener("dashboard-tick", (event) =>
                Queue.offerUnsafe(queue, parse<DashboardTick>(event.data, (tick) => ({ _tag: "Tick", tick }))));
              source.addEventListener("dashboard-error", (event) =>
                Queue.offerUnsafe(queue, parse<{ error?: string }>(event.data, (data) => ({ _tag: "Failure", reason: data.error || "Dashboard stream failed" }))));
              return source;
            }),
            (source) => Effect.sync(() => source.close()),
          )),
  }));
}

export class BrowserLocation extends Context.Service<BrowserLocation, {
  /** The route after each back or forward move. */
  readonly changes: Stream.Stream<AppRoute>;
  /** Push the route's URL, unless the address bar shows it already. */
  readonly push: (route: AppRoute) => Effect.Effect<void>;
  /** Reload the page (the dev server rebuilt the client). */
  readonly reload: Effect.Effect<void>;
}>()("app/BrowserLocation") {
  static readonly layerBrowser = Layer.sync(this, () => ({
    changes: Stream.callback<AppRoute>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onPop = () => Queue.offerUnsafe(queue, routeFromUrl());
          window.addEventListener("popstate", onPop);
          return onPop;
        }),
        (onPop) => Effect.sync(() => window.removeEventListener("popstate", onPop)),
      )),
    push: (route) => Effect.sync(() => saveRoute(route)),
    reload: Effect.sync(() => window.location.reload()),
  }));
}

export class DevReloads extends Context.Service<DevReloads, {
  /** One value each time the dev server asks the page to reload. */
  readonly reloads: Stream.Stream<void>;
}>()("app/DevReloads") {
  static readonly layerBrowser = Layer.sync(this, () => ({
    reloads: typeof EventSource === "undefined"
      ? Stream.empty
      : Stream.callback<void>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const source = new EventSource("/api/dev-events");
            source.addEventListener("reload", () => Queue.offerUnsafe(queue, undefined));
            return source;
          }),
          (source) => Effect.sync(() => source.close()),
        )),
  }));
}
