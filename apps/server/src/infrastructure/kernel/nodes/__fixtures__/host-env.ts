import { Config, Option } from "effect";
import { runSync } from "@server/core/shared/run";

/** One variable of the process environment as it is now, read through Config. */
export function hostEnv(name: string): string | undefined {
  return runSync(Config.option(Config.String(name)).pipe(Config.map(Option.getOrUndefined)));
}

/** PATH, HOME and TMPDIR of the host: the minimal environment of a child process. */
export function minimalChildEnv(): Record<string, string> {
  const tmp = hostEnv("TMPDIR");
  return {
    PATH: hostEnv("PATH") ?? "",
    HOME: hostEnv("HOME") ?? "",
    ...(tmp ? { TMPDIR: tmp } : {}),
  };
}
