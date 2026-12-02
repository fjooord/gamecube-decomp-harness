// `advisory-calibration <command> [--flag value | --flag=value | --switch]`.
// The positional subcommand is why this job parses its own argv instead of
// the server job parser (which rejects a second positional argument).
import { runSync, withEnv } from "@server/core/shared/run";
import { Config, Data, Effect, Option } from "effect";
import { CALIBRATION_ENGINES, type CalibrationEngine } from "./types.js";

/** A calibration command was given a bad argument, or a live engine without the opt-in. */
export class CalibrationArgsError extends Data.TaggedError("CalibrationArgsError")<{ readonly message: string }> {}

const argsError = (message: string) => new CalibrationArgsError({ message });

/** Flags that never take a value. */
const SWITCHES = new Set(["--dry-run", "--write", "--all"]);

// CalibrationArgs stays a TypeScript type: it uses the generic type `Map<string, string | true>`.
export interface CalibrationArgs {
  command: string;
  flags: Map<string, string | true>;
}

export function parseCalibrationArgs(argv: readonly string[]): CalibrationArgs {
  return runSync(parseCalibrationArgsEffect(argv));
}

export const parseCalibrationArgsEffect = (argv: readonly string[]): Effect.Effect<CalibrationArgs, CalibrationArgsError> => Effect.gen(function* () {
  let command = "";
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (!arg.startsWith("--")) {
      if (command) return yield* argsError(`advisory-calibration: unexpected argument ${arg}`);
      command = arg;
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0) {
      flags.set(arg.slice(0, eq), arg.slice(eq + 1));
      continue;
    }
    if (SWITCHES.has(arg)) {
      flags.set(arg, true);
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) return yield* argsError(`advisory-calibration: missing value for ${arg}`);
    flags.set(arg, value);
    i += 1;
  }
  if (!command) return yield* argsError("advisory-calibration: missing command");
  return { command, flags };
});

export function stringFlag(args: CalibrationArgs, name: string): string | undefined {
  return runSync(stringFlagEffect(args, name));
}

export const stringFlagEffect = (args: CalibrationArgs, name: string): Effect.Effect<string | undefined, CalibrationArgsError> => {
  const value = args.flags.get(name);
  if (value === true) return Effect.fail(argsError(`advisory-calibration ${args.command}: ${name} needs a value`));
  return Effect.succeed(value);
};

export function requiredFlag(args: CalibrationArgs, name: string): string {
  return runSync(requiredFlagEffect(args, name));
}

export const requiredFlagEffect = (args: CalibrationArgs, name: string): Effect.Effect<string, CalibrationArgsError> => Effect.gen(function* () {
  const value = yield* stringFlagEffect(args, name);
  if (!value) return yield* argsError(`advisory-calibration ${args.command}: ${name} is required`);
  return value;
});

export function switchFlag(args: CalibrationArgs, name: string): boolean {
  return args.flags.get(name) === true;
}

export function integerFlag(args: CalibrationArgs, name: string): number | undefined {
  return runSync(integerFlagEffect(args, name));
}

export const integerFlagEffect = (args: CalibrationArgs, name: string): Effect.Effect<number | undefined, CalibrationArgsError> => Effect.gen(function* () {
  const value = yield* stringFlagEffect(args, name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return yield* argsError(`advisory-calibration ${args.command}: ${name} must be a non-negative integer`);
  return parsed;
});

export function numberFlag(args: CalibrationArgs, name: string): number | undefined {
  return runSync(numberFlagEffect(args, name));
}

export const numberFlagEffect = (args: CalibrationArgs, name: string): Effect.Effect<number | undefined, CalibrationArgsError> => Effect.gen(function* () {
  const value = yield* stringFlagEffect(args, name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return yield* argsError(`advisory-calibration ${args.command}: ${name} must be a number`);
  return parsed;
});

/** Live model calls are opt-in (plan §6.9, §7.3): `--engine live` needs this set to 1. */
export const LIVE_OPT_IN_ENV = "MODEL_NODES_LIVE";

/** Refuse live model calls unless MODEL_NODES_LIVE=1 in `env`, or in the process environment when no env is given. */
export function assertLiveOptIn(what: string, env?: Record<string, string | undefined>): void {
  runSync(env === undefined ? assertLiveOptInEffect(what) : assertLiveOptInEffect(what).pipe(withEnv(env)));
}

export const assertLiveOptInEffect = (what: string): Effect.Effect<void, CalibrationArgsError | Config.ConfigError> => Effect.gen(function* () {
  const optIn = yield* Config.option(Config.String(LIVE_OPT_IN_ENV));
  if (Option.getOrUndefined(optIn) !== "1") {
    return yield* argsError(`${what}: --engine live makes model calls; set ${LIVE_OPT_IN_ENV}=1 to opt in`);
  }
});

/** The engine; `live` is refused here, before anything is read or written, unless MODEL_NODES_LIVE=1. */
export function engineFlag(args: CalibrationArgs, allowed: readonly CalibrationEngine[] = CALIBRATION_ENGINES): CalibrationEngine {
  return runSync(engineFlagEffect(args, allowed));
}

export const engineFlagEffect = (
  args: CalibrationArgs,
  allowed: readonly CalibrationEngine[] = CALIBRATION_ENGINES,
): Effect.Effect<CalibrationEngine, CalibrationArgsError | Config.ConfigError> => Effect.gen(function* () {
  const value = yield* requiredFlagEffect(args, "--engine");
  if (!allowed.includes(value as CalibrationEngine)) {
    return yield* argsError(`advisory-calibration ${args.command}: --engine must be ${allowed.join(" | ")}`);
  }
  if (value === "live") yield* assertLiveOptInEffect(`advisory-calibration ${args.command}`);
  return value as CalibrationEngine;
});

/** Rejects flags the command does not know, so a typo never silently changes behaviour. */
export function assertKnownFlags(args: CalibrationArgs, known: readonly string[]): void {
  runSync(assertKnownFlagsEffect(args, known));
}

export const assertKnownFlagsEffect = (args: CalibrationArgs, known: readonly string[]): Effect.Effect<void, CalibrationArgsError> => Effect.gen(function* () {
  for (const name of args.flags.keys()) {
    if (!known.includes(name)) return yield* argsError(`advisory-calibration ${args.command}: unknown flag ${name}`);
  }
});
