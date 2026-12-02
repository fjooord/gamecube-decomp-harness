// The one module that writes process.env. Pi, the agent kernel and BAML read
// their settings from process.env themselves, so a Pi session's env overrides
// (PiRunOptions.env) and a test's isolation from host variables can only reach
// them through it. Every other read goes through Config.

/**
 * Set (or, for an undefined value, delete) each variable of `env` in
 * process.env, and return a function that restores the values from before.
 */
export function applyProcessEnvPatch(env: Record<string, string | undefined> | undefined): () => void {
  const entries = Object.entries(env ?? {});
  if (entries.length === 0) return () => {};
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of entries) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  return () => {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}

/** The names of the process.env variables that start with `prefix`. */
export function processEnvNamesWithPrefix(prefix: string): string[] {
  return Object.keys(process.env).filter((name) => name.startsWith(prefix));
}

/** The whole process environment with `overrides` on top, for a child process that inherits it. */
export function processEnvWith(overrides: Record<string, string>): Record<string, string | undefined> {
  return { ...process.env, ...overrides };
}
