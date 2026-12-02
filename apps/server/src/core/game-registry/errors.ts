import { Data } from "effect";

/** A game descriptor, a game config file or a runtime flag is missing, malformed or unknown. */
export class GameConfigError extends Data.TaggedError("GameConfigError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
