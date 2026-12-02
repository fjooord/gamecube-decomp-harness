import tailwindcss from "@tailwindcss/vite";
import { resolve } from "node:path";
import { defineConfig } from "vite";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const CORE_ROOT = resolve(import.meta.dirname, "../../../../codecaine/core");

export default defineConfig({
  root: import.meta.dirname,
  plugins: [tailwindcss()],
  resolve: {
    // The Core viewers and this app share one copy of effect and @effect/ui:
    // a second copy would split the runtime's services and Schemas.
    dedupe: ["effect", "@effect/ui"],
    alias: [{ find: /^@\//, replacement: `${resolve(import.meta.dirname, "src")}/` }],
  },
  server: {
    fs: {
      allow: [REPO_ROOT, CORE_ROOT],
    },
  },
  build: {
    emptyOutDir: true,
    outDir: resolve(import.meta.dirname, "dist"),
    rolldownOptions: {
      treeshake: {
        // The Core packages declare no sideEffects, so their subpath indexes keep
        // the React wrappers they re-export for React hosts, and React with them.
        // Their source modules have no side effects (only their CSS does), so an
        // unused wrapper, and React, drop out of this app's bundle.
        moduleSideEffects: (id: string) => id.endsWith(".css") || !id.startsWith(`${CORE_ROOT}/`),
      },
    },
  },
});
