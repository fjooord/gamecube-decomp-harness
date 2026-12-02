import { Config, Effect, Option } from "effect";

/** True under bun test or NODE_ENV=test, where no command may open a default knowledge root. */
export const underTestRunner: Effect.Effect<boolean> = Effect.gen(function* () {
  const nodeEnv = yield* Config.option(Config.String("NODE_ENV"));
  const bunTest = yield* Config.option(Config.String("BUN_TEST"));
  return Option.contains(nodeEnv, "test") || Option.isSome(bunTest);
}).pipe(Effect.orElseSucceed(() => false));
