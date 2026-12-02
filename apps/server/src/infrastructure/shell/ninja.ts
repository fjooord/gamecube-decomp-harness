import { runCommand, type CommandResult } from "./run-command.js";

/** Kept as a plain alias of runCommand: the Effect body lives there. */
export function runNinja(repoRoot: string, target: string): Promise<CommandResult> {
  return runCommand(repoRoot, ["ninja", target]);
}
