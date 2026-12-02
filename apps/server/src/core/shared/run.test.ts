import { afterEach, describe, expect, test } from "bun:test";
import { Config, Effect, Option } from "effect";
import { applyProcessEnvPatch } from "@server/infrastructure/agent-runtime/runtime/process-env";
import { runPromise, runSync } from "./run";

const KEY = "ORCH_RUN_TEST_LIVE_ENV";
const read = Config.option(Config.String(KEY)).pipe(Effect.map(Option.getOrNull));
const restores: Array<() => void> = [];
const patch = (value: string | undefined) => Effect.sync(() => { restores.push(applyProcessEnvPatch({ [KEY]: value })); });

afterEach(() => {
  while (restores.length) restores.pop()?.();
});

describe("facade runners read the process environment as it is at each lookup", () => {
  test("a variable set in the middle of one run is seen by a later read in that run", () => {
    const seen = runSync(Effect.gen(function* () {
      yield* patch("before");
      const first = yield* read;
      yield* patch("after");
      return [first, yield* read];
    }));
    expect(seen).toEqual(["before", "after"]);
  });

  test("an async run sees a variable set after its first read, and an empty value counts as set", async () => {
    const seen = await runPromise(Effect.gen(function* () {
      yield* patch(undefined);
      const first = yield* read;
      yield* Effect.sleep(1);
      yield* patch("");
      return [first, yield* read];
    }));
    expect(seen).toEqual([null, ""]);
  });
});
