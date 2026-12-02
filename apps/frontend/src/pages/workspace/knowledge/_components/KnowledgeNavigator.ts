/**
 * The knowledge browser's search overlay: the source files, a full-text
 * search, or the entities of one kind, filtered by a query. A query change
 * waits 200 ms before it asks the server.
 */
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Duration, Effect, Layer, Schema, Stream } from "effect";
import { fetchKnowledgeEntities, fetchKnowledgeSearch, type KnowledgeEntity, type KnowledgeSearchHit } from "../api";
import { FACT_LABELS, label } from "../browser-model";
import { AliasesValue, aliasKey, Notice, number, pretty, SourceFileValue, SourceManifestValue, SubjectValue } from "../_lib";

const HitsValue = Schema.declare((value: unknown): value is ReadonlyArray<KnowledgeSearchHit> => Array.isArray(value), { identifier: "KnowledgeSearchHits" });
const EntitiesValue = Schema.declare((value: unknown): value is ReadonlyArray<KnowledgeEntity> => Array.isArray(value), { identifier: "KnowledgeEntities" });

const SECTIONS = [
  ["files", "Source files"],
  ["search", "Search all knowledge"],
  ["game_concept", "Game concepts"],
  ["pattern", "Implementation patterns"],
  ["struct", "Structures"],
  ["struct_field", "Structure fields"],
  ["parameter", "Function parameters"],
  ["translation_unit", "Translation units"],
] as const;
type EntityKind = Parameters<typeof fetchKnowledgeEntities>[0];

const KnowledgeNavigatorProps = Schema.Struct({
  aliases: AliasesValue,
  game: Schema.String,
  manifest: Schema.NullOr(SourceManifestValue),
  file: Schema.String,
});

export const KnowledgeNavigatorMessage = UiSchema.TaggedEnum({
  ChangedNavigatorQuery: {},
  ElapsedQueryDebounce: { section: Schema.String, query: Schema.String, game: Schema.String },
  SucceededSearchKnowledge: { hits: HitsValue },
  SucceededLoadEntities: { entities: EntitiesValue },
  FailedNavigatorLoad: { error: Schema.String },
  UpdatedQuery: { query: Schema.String },
  ChangedSection: { section: Schema.String },
  ClickedMore: { step: Schema.Number },
  ClickedClose: {},
  ClickedFile: { file: SourceFileValue },
  ClickedSubject: { subject: SubjectValue },
});

const KnowledgeNavigatorEvents = UiSchema.TaggedEnum({
  RequestedFile: { file: SourceFileValue },
  RequestedSubject: { subject: SubjectValue },
  RequestedClose: {},
});

const M = KnowledgeNavigatorMessage;

export class SearchKnowledge extends Command.Service<SearchKnowledge>()("knowledge/SearchKnowledge", {
  args: { query: Schema.String, game: Schema.String },
  success: KnowledgeNavigatorMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ game, query }) =>
      fetchKnowledgeSearch(query, game).pipe(
        Effect.match({
          onSuccess: (result) => M.SucceededSearchKnowledge({ hits: result.hits }),
          onFailure: (error) => M.FailedNavigatorLoad({ error: error.message }),
        }),
      );
  }));
}

export class LoadEntities extends Command.Service<LoadEntities>()("knowledge/LoadEntities", {
  args: { kind: Schema.String, query: Schema.String, game: Schema.String },
  success: KnowledgeNavigatorMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ game, kind, query }) =>
      fetchKnowledgeEntities(kind as EntityKind, game, { q: query, limit: 500 }).pipe(
        Effect.match({
          onSuccess: (result) => M.SucceededLoadEntities({ entities: result.entities }),
          onFailure: (error) => M.FailedNavigatorLoad({ error: error.message }),
        }),
      );
  }));
}

const KnowledgeNavigatorDef = Html.component({
  name: "KnowledgeNavigator",
  props: KnowledgeNavigatorProps,
  model: Schema.Struct({
    section: Schema.String,
    query: Schema.String,
    limit: Schema.Number,
    hits: Schema.NullOr(HitsValue),
    entities: Schema.NullOr(EntitiesValue),
    error: Schema.String,
  }),
  message: KnowledgeNavigatorMessage,
  events: KnowledgeNavigatorEvents,
});

export const KnowledgeNavigatorNoDeps = KnowledgeNavigatorDef.make({
  init: () => ({ section: "files", query: "", limit: 60, hits: null, entities: null, error: "" }),
  update: {
    ChangedNavigatorQuery: ($) => $.evolve({ limit: 60, error: "", hits: null, entities: null }),
    ElapsedQueryDebounce: ($, { game, query, section }) =>
      section === "search"
        ? query.trim().length >= 2 ? $.run(SearchKnowledge.make({ query, game })) : $.model
        : section !== "files"
        ? $.run(LoadEntities.make({ kind: section, query, game }))
        : $.model,
    SucceededSearchKnowledge: ($, { hits }) => $.evolve({ hits }),
    SucceededLoadEntities: ($, { entities }) => $.evolve({ entities }),
    FailedNavigatorLoad: ($, { error }) => $.evolve({ error }),
    UpdatedQuery: ($, { query }) => $.evolve({ query }),
    ChangedSection: ($, { section }) => $.evolve({ section }),
    ClickedMore: ($, { step }) => $.evolve({ limit: (n) => n + step }),
    ClickedClose: ($) => $.emit(KnowledgeNavigatorEvents.RequestedClose()),
    ClickedFile: ($, { file }) => $.emit(KnowledgeNavigatorEvents.RequestedFile({ file })),
    ClickedSubject: ($, { subject }) => $.emit(KnowledgeNavigatorEvents.RequestedSubject({ subject })),
  },
  // Each change of the section, the query or the game clears the results at once, and asks again after 200 ms.
  subscriptions: ($) => [
    Subscription.make("navigatorQuery", [$.model.section, $.model.query, $.props.game], ([section, query, game]) =>
      Stream.concat(
        Stream.make(M.ChangedNavigatorQuery()),
        Stream.fromEffect(Effect.sleep(Duration.millis(200)).pipe(Effect.as(M.ElapsedQueryDebounce({ section, query, game })))),
      )),
  ],
  view: (h, model) => {
    const { aliases, file, manifest } = h.props;
    const { entities, error, hits, limit, query, section } = model;
    const files = manifest?.files.filter((f) => f.path.toLowerCase().includes(query.toLowerCase())) ?? [];
    const alias = (key: string) => aliases[key];
    return h.div.class("kb-navigator").children(
      h.div.class("kb-panel-heading").children(
        h.strong.children("Browse knowledge"),
        h.button.class("kb-icon-button").on("click", M.ClickedClose()).attr("aria-label", "Close browser").children("×"),
      ),
      h.label.class("kb-search").children(
        h.span.children("⌕"),
        h.input
          .attr("aria-label", "Filter knowledge browser")
          .value(query)
          .on("input", ({ value }) => M.UpdatedQuery({ query: value }))
          .attr("placeholder", section === "files" ? "Find a file…" : "Find a name or idea…"),
      ),
      h.select.class("kb-select").attr("aria-label", "Browse category").value(section).on("change", ({ value }) => M.ChangedSection({ section: value })).children(
        SECTIONS.map(([id, name]) => h.option.key(id).attr("value", id).children(name)),
      ),
      h.div.class("kb-nav-list").children(
        error
          ? Notice(h, error, true)
          : section === "files"
          ? [
            h.div.key("count").class("kb-small-label").children(`${number(files.length)} files · source snapshot`),
            ...files.slice(0, limit).map((f) =>
              h.button.key(f.path).class(`kb-file ${f.path === file ? "selected" : ""}`).on("click", M.ClickedFile({ file: f })).children(
                h.span.class("kb-file-icon").children(f.path.endsWith(".h") ? "H" : "C"),
                h.span.children(
                  h.strong.children(f.path.split("/").at(-1) ?? ""),
                  h.small.children(f.path.replace(/^src\//, "").split("/").slice(0, -1).join("/")),
                ),
                h.em.children(f.targets ? String(f.targets) : ""),
              )
            ),
            files.length === 0 && manifest ? Notice(h, "No files match this filter.").key("none") : null,
            !manifest ? Notice(h, "Loading source catalog…").key("loading") : null,
            limit < files.length ? h.button.key("more").class("kb-more").on("click", M.ClickedMore({ step: 100 })).children("Show next 100 files") : null,
          ]
          : section === "search"
          ? query.trim().length < 2
            ? Notice(h, "Search by canonical name, proposed name, or what something does.")
            : hits === null
            ? Notice(h, "Searching…")
            : hits.length === 0
            ? Notice(h, "No matching knowledge.")
            : [
              h.div.key("count").class("kb-small-label").children(`${hits.length} results${hits.length === 100 ? " · refine to narrow" : ""}`),
              ...hits.map((hit, i) => {
                const proposed = alias(aliasKey(hit.subject));
                return h.button.key(`${hit.subject.id}:${i}`).class("kb-search-hit").on("click", M.ClickedSubject({ subject: hit.subject })).children(
                  h.small.children(`${pretty(hit.subject.kind)}${hit.fact_type ? ` · ${FACT_LABELS[hit.fact_type] ?? pretty(hit.fact_type)}` : ""}`),
                  h.strong.children(label(hit.subject)),
                  proposed ? h.span.class("kb-alias").children(`Proposed: ${proposed}`) : null,
                  h.p.children(hit.snippet.replace(/<[^>]*>/g, "")),
                );
              }),
            ]
          : entities === null
          ? Notice(h, "Loading records…")
          : [
            h.div.key("count").class("kb-small-label").children(`${entities.length} results${entities.length === 500 ? " · filter to find more" : ""}`),
            ...entities.slice(0, limit).map((entity) => {
              const proposed = alias(entity.locator);
              return h.button
                .key(entity.id)
                .class("kb-search-hit")
                .on("click", M.ClickedSubject({ subject: { subjectKind: "entity", id: entity.id, kind: entity.kind, locator: entity.locator, identityStatus: entity.identity_status } }))
                .children(
                  h.strong.children(entity.locator.split(/[/:]/).filter(Boolean).at(-1) ?? ""),
                  proposed ? h.span.class("kb-alias").children(`Proposed: ${proposed}`) : null,
                  h.small.children(`${entity.fact_count} facts · ${entity.link_count} relationships`),
                  h.p.children(entity.locator),
                );
            }),
            entities.length === 0 ? Notice(h, "No records match this filter.").key("none") : null,
            limit < entities.length ? h.button.key("more").class("kb-more").on("click", M.ClickedMore({ step: 100 })).children("Show more records") : null,
          ],
      ),
    );
  },
});

export const KnowledgeNavigator = KnowledgeNavigatorNoDeps.pipe(Component.provide(Layer.mergeAll(SearchKnowledge.layer, LoadEntities.layer)));
