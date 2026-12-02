import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    dedupe: ["effect", "@effect/ui"],
    alias: [{ find: /^@\//, replacement: `${resolve(import.meta.dirname, "src")}/` }],
  },
  test: {
    include: ["src/**/*.test.ts"],
    // Bun runs vitest on dev-01, which has no Node. Bun cannot start vitest's fork workers.
    pool: "threads",
  },
});
