import type { ResolvedGame } from "./resolver.js";

// TODO(port:S-STRUCT) GameRuntimeContext stays a TypeScript type: it uses the imported type ResolvedGame.
export interface GameRuntimeContext {
  game: ResolvedGame | null;
  repoRoot: string;
  stateDir: string;
  graphDbPath: string;
  usePathOverrides: boolean;
}
