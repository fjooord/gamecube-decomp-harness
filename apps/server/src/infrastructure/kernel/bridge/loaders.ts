import {
  createDefaultCatalog,
  hashContent,
  type CreateDefaultCatalogOptions,
  type Loader,
  type LoaderCatalog,
  type LoaderResolveContext,
} from "@agent-kernel/kernel/context/loaders";

export const MELEE_SESSION_CONTEXT_LOADER_KIND = "melee-session-context";
export const MELEE_INLINE_CONTEXT_LOADER_KINDS = [
  "worker-packet",
  "integration-conflict-item",
  "integration-queue-summary",
  "pr-index-context",
  "pr-slice-diff",
  "review-lint-findings",
  "pr-fixer-context",
  "standard-examples",
  "pr-split-context",
  "curator-context",
  "reconcile-context",
  "worker-summarizer-context",
  "librarian-v2-context",
  "backfill-librarian-context",
  "qa-repair-item",
  "qa-repair-queue-summary",
] as const;

// TODO(port:S-STRUCT) MeleeSessionContextLoaderDeclaration stays a TypeScript type: it mixes an index signature with named keys.
export interface MeleeSessionContextLoaderDeclaration {
  kind: typeof MELEE_SESSION_CONTEXT_LOADER_KIND;
  label?: string;
  [key: string]: unknown;
}

export type MeleeInlineContextLoaderKind = (typeof MELEE_INLINE_CONTEXT_LOADER_KINDS)[number];

// TODO(port:S-STRUCT) MeleeInlineContextLoaderDeclaration stays a TypeScript type: it mixes an index signature with named keys.
export interface MeleeInlineContextLoaderDeclaration {
  kind: MeleeInlineContextLoaderKind;
  ref?: string;
  label?: string;
  content?: string;
  [key: string]: unknown;
}

// TODO(port:S-STRUCT) CreateMeleeLoaderCatalogOptions stays a TypeScript type: it uses the imported type CreateDefaultCatalogOptions.
export interface CreateMeleeLoaderCatalogOptions extends CreateDefaultCatalogOptions {
  includeSessionContextLoader?: boolean;
  includeInlineContextLoaders?: boolean;
}

function renderSessionContext(ctx: LoaderResolveContext): string {
  const appSessionId = typeof ctx.sessionData?.appSessionId === "string"
    ? ctx.sessionData.appSessionId
    : null;
  return JSON.stringify(
    {
      appSessionId,
      containerId: ctx.containerId ?? null,
      activeSessionDir: ctx.activeSessionDir ?? null,
      sessionData: ctx.sessionData ?? null,
    },
    null,
    2,
  );
}

export function createMeleeSessionContextLoader(): Loader<MeleeSessionContextLoaderDeclaration> {
  // TODO(port:A-CALLBACK): resolve: convertible: no await or throw in try, no runner in reach, no returned Promise
  return {
    kind: MELEE_SESSION_CONTEXT_LOADER_KIND,
    async resolve(_decl, ctx) {
      const content = renderSessionContext(ctx);
      return {
        status: content === "{}" ? "empty" : "ok",
        content,
        bytes: Buffer.byteLength(content, "utf8"),
        hash: hashContent(content),
      };
    },
  };
}

export function createMeleeInlineContextLoader(
  kind: MeleeInlineContextLoaderKind,
): Loader<MeleeInlineContextLoaderDeclaration> {
  // TODO(port:A-CALLBACK): resolve: convertible: no await or throw in try, no runner in reach, no returned Promise
  return {
    kind,
    async resolve(decl) {
      const content = typeof decl.content === "string" ? decl.content : "";
      return {
        status: content ? "ok" : "empty",
        content,
        bytes: Buffer.byteLength(content, "utf8"),
        hash: hashContent(content),
      };
    },
  };
}

export function registerMeleeLoaders(catalog: LoaderCatalog): LoaderCatalog {
  if (!catalog.has(MELEE_SESSION_CONTEXT_LOADER_KIND)) {
    catalog.register(createMeleeSessionContextLoader());
  }
  for (const kind of MELEE_INLINE_CONTEXT_LOADER_KINDS) {
    if (!catalog.has(kind)) catalog.register(createMeleeInlineContextLoader(kind));
  }
  return catalog;
}

export function createMeleeLoaderCatalog(
  options: CreateMeleeLoaderCatalogOptions = {},
): LoaderCatalog {
  const catalog = createDefaultCatalog(options);
  if ((options.includeSessionContextLoader ?? true) || (options.includeInlineContextLoaders ?? true)) {
    registerMeleeLoaders(catalog);
  }
  return catalog;
}
