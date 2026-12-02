import { runCommand, type CommandResult } from "./run-command.js";

// TODO(port:A-FN): runNinja: it returns `runCommand(repoRoot, ["ninja", target])`, which may be a Promise
export async function runNinja(repoRoot: string, target: string): Promise<CommandResult> {
  return runCommand(repoRoot, ["ninja", target]);
}
