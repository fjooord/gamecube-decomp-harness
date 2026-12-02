import { afterEach, describe, expect, it } from "@effect/vitest"
import { routeFromUrl, routeToUrl } from "./routing";

const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
function locationAt(path: string) {
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: new URL(path, "http://localhost:3000") } });
}
afterEach(() => {
  if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

describe("harness routes", () => {
  it("current navigation needs only a game and workflow, including detail links", () => {
    locationAt("/");
    const route = { kind: "workspace", section: "harness", harnessSub: "run", harnessDetail: { kind: "epoch", id: "epoch/2" }, gameId: "melee" } as const;
    expect(routeToUrl(route)).toBe("/harness/run/epoch/epoch%2F2?gameId=melee");
    locationAt(routeToUrl(route));
    expect(routeFromUrl()).toEqual(route);
  });
  it("history opens boundary evidence", () => {
    locationAt("/harness/history?gameId=melee");
    expect(routeFromUrl()).toMatchObject({ section: "harness", harnessSub: "artifacts" });
  });
  it("retired cycle routes and query aliases are not recognized", () => {
    locationAt("/cycles/legacy-1/run?gameId=melee");
    expect(routeFromUrl()).toEqual({ kind: "dashboard" });
    locationAt("/?page=cycle");
    expect(routeFromUrl()).toEqual({ kind: "dashboard" });
  });
});

describe("reviews route", () => {
  it("the evidence-review section round-trips with its game", () => {
    const route = { kind: "workspace", section: "reviews", gameId: "sms" } as const;
    expect(routeToUrl(route)).toBe("/reviews?gameId=sms");
    locationAt(routeToUrl(route));
    expect(routeFromUrl()).toEqual(route);
  });
});
