/**
 * The Knowledge section: the game's source snapshot as an editor (a file
 * explorer, the source reader, and the knowledge record of the selected
 * function, data target, type or concept), a search overlay, and the
 * evidence behind each fact. Selecting a subject records the last one, so
 * Back returns to it.
 */
import { Command, Component, Mount, Subscription, UiSchema, type UiStruct } from "@effect/ui";
import { Html, HtmlCommand } from "@effect/ui/html";
import { Context, Data, Effect, Layer, Schema, Stream } from "effect";
import { WorkspacePageEvents, WorkspacePageProps, workspaceRoute, type WorkspacePageProps as PageProps } from "@/pages/workspace/_lib/page";
import { fetchKnowledgeRecord, fetchKnowledgeUnitTargets, type KnowledgeEvidence, type KnowledgeFact, type KnowledgeRecordResponse, type SubjectIdentity } from "./api";
import { asTarget, FACT_LABELS, identityExplanation, label, proposalConfidence, recordQuery, type SourceFile, type SourceFileView, type SourceManifest } from "./browser-model";
import { FileTree } from "./_components/FileTree";
import { KnowledgeNavigator } from "./_components/KnowledgeNavigator";
import { SourceReader } from "./_components/SourceReader";
import {
  AliasesValue,
  aliasKey,
  date,
  EvidenceValue,
  errorText,
  Notice,
  pretty,
  RecordValue,
  SourceFileValue,
  SourceFileViewValue,
  SourceManifestValue,
  SubjectValue,
  UnitTargetsValue,
} from "./_lib";
import "./browser.css";

const IndexEntity = Schema.Struct({ id: Schema.String, kind: Schema.String, locator: Schema.String, parent: Schema.NullOr(Schema.String) });
const KnowledgeIndexValue = Schema.Struct({ aliases: AliasesValue, entities: Schema.Array(IndexEntity) });
type KnowledgeIndex = typeof KnowledgeIndexValue.Type;

const InspectorTab = Schema.Literals(["facts", "relations", "history", "identity"]);
const INSPECTOR_TABS = [["facts", "Overview"], ["relations", "Related"], ["history", "History"], ["identity", "Identity"]] as const;

const KnowledgePageModel = Schema.Struct({
  index: KnowledgeIndexValue,
  manifest: Schema.NullOr(SourceManifestValue),
  catalogError: Schema.String,
  file: Schema.NullOr(SourceFileValue),
  source: Schema.NullOr(SourceFileViewValue),
  sourceError: Schema.String,
  unit: Schema.NullOr(UnitTargetsValue),
  selected: Schema.NullOr(SubjectValue),
  record: Schema.NullOr(RecordValue),
  loading: Schema.Boolean,
  recordError: Schema.String,
  browse: Schema.Boolean,
  jumpLine: Schema.Number,
  evidence: Schema.NullOr(EvidenceValue),
  copied: Schema.Boolean,
  /** Counts the Refresh clicks: each reloads the index and the record. */
  refresh: Schema.Number,
  history: Schema.Array(SubjectValue),
  tab: InspectorTab,
  relatedLimit: Schema.Number,
  /** The facts whose reasoning and sources are open. */
  openFacts: Schema.Array(Schema.String),
});
export type KnowledgePageModel = typeof KnowledgePageModel.Type;

export const KnowledgePageMessage = UiSchema.TaggedEnum({
  ChangedIndexQuery: { game: Schema.String },
  SucceededLoadKnowledgeIndex: { index: KnowledgeIndexValue },
  FailedLoadKnowledgeIndex: {},
  ChangedGame: { game: Schema.String },
  SucceededLoadManifest: { manifest: SourceManifestValue },
  FailedLoadManifest: { error: Schema.String },
  ChangedSourceQuery: { game: Schema.String, path: Schema.String, unit: Schema.NullOr(Schema.String) },
  SucceededLoadSourceFile: { source: SourceFileViewValue },
  SucceededLoadUnitTargets: { unit: UnitTargetsValue },
  FailedLoadSource: { error: Schema.String },
  ChangedRecordQuery: { game: Schema.String, key: Schema.String },
  SucceededLoadKnowledgeRecord: { record: RecordValue },
  FailedLoadKnowledgeRecord: { error: Schema.String },
  RequestedFileTree: { file: SourceFileValue },
  RequestedFileNavigator: { file: SourceFileValue },
  RequestedSubjectNavigator: { subject: SubjectValue },
  RequestedCloseNavigator: {},
  RequestedSubjectReader: { subject: SubjectValue },
  RequestedLineReader: { line: Schema.Number },
  ClickedExplorerSearch: {},
  ClickedScrim: {},
  ClickedBack: {},
  ClickedRefresh: {},
  ChangedSymbol: { value: Schema.String },
  ClickedTab: { tab: InspectorTab },
  ClickedMoreRelated: {},
  ClickedReasoning: { factId: Schema.String },
  ClickedSubject: { subject: SubjectValue },
  ClickedEvidence: { evidence: EvidenceValue },
  ClickedCloseEvidence: {},
  PressedEvidenceEscape: {},
  ClickedCopyEvidence: {},
  SucceededWriteClipboard: {},
  FailedWriteClipboard: {},
  ClickedOpenCitedSource: { path: Schema.String, line: Schema.Number },
});
export type KnowledgePageMessage = typeof KnowledgePageMessage.Type;

const M = KnowledgePageMessage;

/** The game's source export is missing or unreadable. */
class SourceExportError extends Data.TaggedError("SourceExportError")<{ readonly message: string }> {}

const UNAVAILABLE = "Source preview unavailable. Refresh the source export for this game.";

/** The game's exported source snapshot: `/knowledge-source/<game>/<file>.json`. */
class KnowledgeSource extends Context.Service<KnowledgeSource, {
  readonly json: <T>(game: string, file: string) => Effect.Effect<T, SourceExportError>;
}>()("knowledge/KnowledgeSource") {
  static readonly layer = Layer.succeed(this, {
    json: <T>(game: string, file: string) =>
      Effect.gen(function* () {
        const url = `/knowledge-source/${encodeURIComponent(game)}/${file.split("/").map(encodeURIComponent).join("/")}.json`;
        const failed = (cause: unknown) => new SourceExportError({ message: errorText(cause) });
        const response = yield* Effect.tryPromise({ try: () => fetch(url), catch: failed });
        if (!response.ok || !response.headers.get("content-type")?.includes("json")) return yield* new SourceExportError({ message: UNAVAILABLE });
        return (yield* Effect.tryPromise({ try: () => response.json(), catch: failed })) as T;
      }),
  });
}

class LoadKnowledgeIndex extends Command.Service<LoadKnowledgeIndex>()("knowledge/LoadKnowledgeIndex", {
  args: { game: Schema.String },
  success: KnowledgePageMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const source = yield* KnowledgeSource;
    return ({ game }) =>
      source.json<KnowledgeIndex & { confidence?: Record<string, number> }>(game, "knowledge-index").pipe(
        Effect.match({
          onSuccess: (index) =>
            M.SucceededLoadKnowledgeIndex({
              index: {
                entities: index.entities,
                aliases: Object.fromEntries(Object.entries(index.aliases).map(([key, name]) => [key, `${name} · ${proposalConfidence(index.confidence?.[key])}`])),
              },
            }),
          onFailure: () => M.FailedLoadKnowledgeIndex(),
        }),
      );
  }));
}

export class LoadManifest extends Command.Service<LoadManifest>()("knowledge/LoadManifest", {
  args: { game: Schema.String },
  success: KnowledgePageMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const source = yield* KnowledgeSource;
    return ({ game }) =>
      source.json<SourceManifest>(game, "manifest").pipe(
        Effect.match({
          onSuccess: (manifest) => M.SucceededLoadManifest({ manifest }),
          onFailure: (error) => M.FailedLoadManifest({ error: error.message }),
        }),
      );
  }));
}

export class LoadSourceFile extends Command.Service<LoadSourceFile>()("knowledge/LoadSourceFile", {
  args: { game: Schema.String, path: Schema.String },
  success: KnowledgePageMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const source = yield* KnowledgeSource;
    return ({ game, path }) =>
      source.json<SourceFileView>(game, path).pipe(
        Effect.match({
          onSuccess: (view) => M.SucceededLoadSourceFile({ source: view }),
          onFailure: (error) => M.FailedLoadSource({ error: error.message }),
        }),
      );
  }));
}

export class LoadUnitTargets extends Command.Service<LoadUnitTargets>()("knowledge/LoadUnitTargets", {
  args: { game: Schema.String, unit: Schema.String },
  success: KnowledgePageMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ game, unit }) =>
      fetchKnowledgeUnitTargets(unit, game).pipe(
        Effect.match({
          onSuccess: (targets) => M.SucceededLoadUnitTargets({ unit: targets }),
          onFailure: (error) => M.FailedLoadSource({ error: error.message }),
        }),
      );
  }));
}

export class LoadKnowledgeRecord extends Command.Service<LoadKnowledgeRecord>()("knowledge/LoadKnowledgeRecord", {
  args: { game: Schema.String, subject: SubjectValue },
  success: KnowledgePageMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ game, subject }) =>
      fetchKnowledgeRecord(game, recordQuery(subject)).pipe(
        Effect.match({
          onSuccess: (record) => M.SucceededLoadKnowledgeRecord({ record }),
          onFailure: (error) => M.FailedLoadKnowledgeRecord({ error: error.message }),
        }),
      );
  }));
}

class WriteClipboard extends Command.Service<WriteClipboard>()("knowledge/WriteClipboard", {
  args: { text: Schema.String },
  success: KnowledgePageMessage,
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ text }) =>
      Effect.tryPromise(() => navigator.clipboard.writeText(text)).pipe(
        Effect.match({ onSuccess: () => M.SucceededWriteClipboard(), onFailure: () => M.FailedWriteClipboard() }),
      );
  }));
}

/** The evidence's buttons for Tab: the focus wraps from the last to the first, and back with Shift. */
export const evidenceFocusTrap = (dialog: HTMLElement): Effect.Effect<void, never, import("effect").Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const keydown = (event: KeyboardEvent) => {
        if (event.key !== "Tab") return;
        const buttons = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        const first = buttons[0];
        const last = buttons.at(-1);
        const active = dialog.ownerDocument.activeElement;
        if (event.shiftKey && active === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first?.focus();
        }
      };
      dialog.addEventListener("keydown", keydown);
      return keydown;
    }),
    (keydown) => Effect.sync(() => dialog.removeEventListener("keydown", keydown)),
  );

const TrapEvidenceFocus = Mount.make("TrapEvidenceFocus", {}, (dialog: HTMLElement) =>
  evidenceFocusTrap(dialog).pipe(Effect.andThen(Effect.never)));

const CloseEvidenceButton = Html.ref("CloseEvidenceButton", "button");
const silent = () => Component.noop;

const gameOf = (props: PageProps): string => (workspaceRoute(props.route).gameId ?? props.form.gameId) || "melee";

const subjectKey = (subject: SubjectIdentity | null): string => (subject ? `${subject.subjectKind}:${subject.id}` : "");

const unitSubject = (entity: { id: string; locator: string }): SubjectIdentity =>
  ({ subjectKind: "entity", id: entity.id, kind: "translation_unit", locator: entity.locator, identityStatus: "active" });

const fileOfSubject = (manifest: SourceManifest | null, subject: SubjectIdentity): SourceFile | undefined =>
  manifest?.files.find((f) => (subject.subjectKind === "target" ? f.unit === subject.unit : f.path === subject.locator));

const CODE_EVIDENCE = /^code:\/\/([^/]+)\/(.+?)#L(\d+)(?:-L?(\d+))?$/;

const KnowledgePageDef = Html.component({
  name: "KnowledgePage",
  props: WorkspacePageProps,
  model: KnowledgePageModel,
  message: KnowledgePageMessage,
  events: WorkspacePageEvents,
});

type Fields = UiStruct.EvolveFields<KnowledgePageModel>;

/** Opens a subject: the last one goes on the history, and its file opens unless the reader asked to keep it. */
const openSubject = (model: KnowledgePageModel, subject: SubjectIdentity, keepFile = false): Fields => {
  const { file, manifest, selected } = model;
  const found = fileOfSubject(manifest, subject);
  return {
    history: (history) => (selected ? [...history.slice(-19), selected] : history),
    selected: subject,
    jumpLine: 0,
    browse: false,
    file: (current) => (!keepFile && found && found.path !== file?.path ? found : current),
  };
};

/** Opens a file; the open file again selects its unit record. */
const openFile = (model: KnowledgePageModel, f: SourceFile): Fields => {
  const { file, unit } = model;
  if (f.path === file?.path) {
    return { jumpLine: 0, browse: false, selected: (current) => (unit?.unit_entity ? unitSubject(unit.unit_entity) : current) };
  }
  return { jumpLine: 0, selected: null, file: f, browse: false, history: [] };
};

export const KnowledgePageNoDeps = KnowledgePageDef.make({
  init: () => ({
    index: { aliases: {}, entities: [] },
    manifest: null,
    catalogError: "",
    file: null,
    source: null,
    sourceError: "",
    unit: null,
    selected: null,
    record: null,
    loading: false,
    recordError: "",
    browse: false,
    jumpLine: 0,
    evidence: null,
    copied: false,
    refresh: 0,
    history: [],
    tab: "facts" as const,
    relatedLimit: 12,
    openFacts: [],
  }),
  update: {
    ChangedIndexQuery: ($, { game }) => $.run(LoadKnowledgeIndex.make({ game })),
    SucceededLoadKnowledgeIndex: ($, { index }) => $.evolve({ index }),
    FailedLoadKnowledgeIndex: ($) => $.model,
    ChangedGame: ($, { game }) =>
      $.evolve({ selected: null, record: null, manifest: null, file: null, history: [], catalogError: "" }).run(LoadManifest.make({ game })),
    SucceededLoadManifest: ($, { manifest }) =>
      $.evolve({ manifest, file: manifest.files.find((f) => f.path === "src/melee/cm/camera.c") ?? manifest.files.find((f) => f.unit) ?? manifest.files[0] ?? null }),
    FailedLoadManifest: ($, { error }) => $.evolve({ catalogError: error }),
    ChangedSourceQuery: ($, { game, path, unit }) => {
      const reset = $.evolve({ source: null, sourceError: "", unit: null });
      if (!path) return reset;
      const loading = reset.run(LoadSourceFile.make({ game, path }));
      return unit ? loading.run(LoadUnitTargets.make({ game, unit })) : loading;
    },
    SucceededLoadSourceFile: ($, { source }) => $.evolve({ source }),
    SucceededLoadUnitTargets: ($, { unit }) =>
      $.evolve({ unit, selected: (current) => current ?? (unit.unit_entity ? unitSubject(unit.unit_entity) : null) }),
    FailedLoadSource: ($, { error }) => $.evolve({ sourceError: error }),
    ChangedRecordQuery: ($, { game }) => {
      const selected = $.model.selected;
      const reset = $.evolve({ record: null, recordError: "", evidence: null, tab: "facts", relatedLimit: 12, openFacts: [] });
      return selected ? reset.evolve({ loading: true }).run(LoadKnowledgeRecord.make({ game, subject: selected })) : reset.evolve({ loading: false });
    },
    SucceededLoadKnowledgeRecord: ($, { record }) => $.evolve({ record, loading: false }),
    FailedLoadKnowledgeRecord: ($, { error }) => $.evolve({ recordError: error, loading: false }),
    RequestedFileTree: ($, { file }) => $.evolve(openFile($.model, file)),
    RequestedFileNavigator: ($, { file }) => $.evolve(openFile($.model, file)),
    RequestedSubjectNavigator: ($, { subject }) => $.evolve(openSubject($.model, subject)),
    RequestedCloseNavigator: ($) => $.evolve({ browse: false }),
    RequestedSubjectReader: ($, { subject }) => $.evolve(openSubject($.model, subject, true)),
    RequestedLineReader: ($, { line }) => $.evolve({ jumpLine: line }),
    ClickedExplorerSearch: ($) => $.evolve({ browse: true }),
    ClickedScrim: ($) => $.evolve({ browse: false }),
    ClickedBack: ($) => {
      const previous = $.model.history.at(-1);
      if (!previous) return $.model;
      const found = fileOfSubject($.model.manifest, previous);
      return $.evolve({ history: (history) => history.slice(0, -1), selected: previous, file: (current) => found ?? current });
    },
    ClickedRefresh: ($) => $.evolve({ refresh: (n) => n + 1 }),
    ChangedSymbol: ($, { value }) => {
      const { file, unit } = $.model;
      const target = unit?.targets.find((t) => t.stable_key === value);
      if (unit && target) return $.evolve(openSubject($.model, asTarget(unit.unit, target)));
      return file ? $.evolve(openFile($.model, file)) : $.model;
    },
    ClickedTab: ($, { tab }) => $.evolve({ tab }),
    ClickedMoreRelated: ($) => $.evolve({ relatedLimit: (n) => n + 30 }),
    ClickedReasoning: ($, { factId }) =>
      $.evolve({ openFacts: (open) => (open.includes(factId) ? open.filter((id) => id !== factId) : [...open, factId]) }),
    ClickedSubject: ($, { subject }) => $.evolve(openSubject($.model, subject)),
    ClickedEvidence: ($, { evidence }) => $.evolve({ evidence, copied: false }).run(HtmlCommand.focus(CloseEvidenceButton, silent)),
    ClickedCloseEvidence: ($) => $.evolve({ evidence: null }),
    PressedEvidenceEscape: ($) => $.evolve({ evidence: null }),
    ClickedCopyEvidence: ($) => ($.model.evidence ? $.run(WriteClipboard.make({ text: $.model.evidence.locator })) : $.model),
    SucceededWriteClipboard: ($) => $.evolve({ copied: true }),
    FailedWriteClipboard: ($) => $.evolve({ copied: false }),
    ClickedOpenCitedSource: ($, { line, path }) => {
      const f = $.model.manifest?.files.find((item) => item.path === path);
      return f ? $.evolve({ file: f, jumpLine: line, evidence: null }) : $.model;
    },
  },
  // Each load follows what it depends on, as the React browser's effects did.
  subscriptions: ($) => {
    const game = gameOf($.props);
    const { file, refresh, selected } = $.model;
    return [
      Subscription.make("index", [game, refresh], ([g]) => Stream.make(M.ChangedIndexQuery({ game: g }))),
      Subscription.make("game", game, (g) => Stream.make(M.ChangedGame({ game: g }))),
      Subscription.make("source", [game, file?.path ?? "", file?.unit ?? null], ([g, path, unit]) => Stream.make(M.ChangedSourceQuery({ game: g, path, unit }))),
      Subscription.make("record", [game, subjectKey(selected), refresh], ([g, key]) => Stream.make(M.ChangedRecordQuery({ game: g, key }))),
    ];
  },
  view: (h, model) => {
    const game = gameOf(h.props);
    const { file, index, manifest, selected, unit } = model;
    const aliases = index.aliases;
    return h.div.class("flex min-h-0 flex-1 flex-col").attr("aria-label", `${h.props.view.game?.displayName ?? "No game selected"} knowledge`).children(
      h.div.class("kb-lab kb-editor").children(
        h.div.key("title").class("kb-editor-title").children(
          h.strong.children("Knowledge"),
          h.span.children(game),
          h.span.class("kb-revision").children(`Source snapshot ${manifest?.revision.slice(0, 10) ?? "…"} · KB live`),
        ),
        model.catalogError ? Notice(h, model.catalogError, true).key("catalog-error") : null,
        h.div.key("layout").class("kb-editor-layout").children(
          h.aside.class("kb-explorer").children(
            FileTree(h, {
              props: { aliases, files: manifest?.files ?? [], selected: file?.path ?? "" },
              onEmit: { RequestedFile: ({ file: f }) => M.RequestedFileTree({ file: f }) },
            }),
            h.button.class("kb-explorer-search").on("click", M.ClickedExplorerSearch()).children("Search knowledge…"),
          ),
          h.main.class("kb-editor-main").children(
            h.div.class("kb-editor-tab").children(
              file?.path.split("/").at(-1) ?? "Source",
              h.span.children("Canonical file · read-only"),
              file && aliases[file.path] ? h.span.class("kb-alias").children(`Proposed: ${aliases[file.path]}`) : null,
            ),
            h.div.class("kb-editor-path").children(file?.path ?? ""),
            SourceReader(h, {
              key: file?.path ?? "empty",
              props: {
                source: model.source?.path === file?.path ? model.source : null,
                error: model.sourceError,
                activeKey: selected?.subjectKind === "target" ? selected.stableKey : null,
                jumpLine: model.jumpLine,
              },
              onEmit: {
                RequestedSubject: ({ subject }) => M.RequestedSubjectReader({ subject }),
                RequestedLine: ({ line }) => M.RequestedLineReader({ line }),
              },
            }),
          ),
          h.aside.class("kb-inspector-rail").children(
            h.div.class("kb-panel-heading").children(
              h.strong.children("KNOWLEDGE"),
              h.div.children(
                h.button.class("kb-icon-button").on("click", M.ClickedBack()).disabled(!model.history.length).attr("aria-label", "Back to previous knowledge record").children("←"),
                h.button.class("kb-icon-button").on("click", M.ClickedRefresh()).attr("aria-label", "Refresh selected knowledge").children("↻"),
              ),
            ),
            h.select
              .class("kb-symbol-select")
              .attr("aria-label", "File symbols")
              .value(selected?.subjectKind === "target" ? selected.stableKey : "")
              .on("change", ({ value }) => M.ChangedSymbol({ value }))
              .children(
                h.option.key("overview").attr("value", "").children("File overview"),
                (unit?.targets ?? []).map((t) =>
                  h.option.key(t.stable_key).attr("value", t.stable_key).children(
                    `${t.symbol ?? t.kind}${aliases[t.stable_key] ? ` → ${aliases[t.stable_key]} [proposed]` : " [canonical]"}`,
                  )
                ),
              ),
            Inspector(h, model),
          ),
        ),
        model.browse
          ? h.button.key("scrim").class("kb-nav-scrim").attr("aria-label", "Close knowledge browser").on("click", M.ClickedScrim())
          : null,
        model.browse
          ? h.aside.key("overlay").class("kb-nav-overlay").children(
            KnowledgeNavigator(h, {
              props: { aliases, game, manifest, file: file?.path ?? "" },
              onEmit: {
                RequestedFile: ({ file: f }) => M.RequestedFileNavigator({ file: f }),
                RequestedSubject: ({ subject }) => M.RequestedSubjectNavigator({ subject }),
                RequestedClose: () => M.RequestedCloseNavigator(),
              },
            }),
          )
          : null,
        model.evidence ? EvidenceDialog(h, model, model.evidence).key("evidence") : null,
      ),
    );
  },
});

/** The record of the selected subject: its name, then the Overview, Related, History and Identity tabs. */
const Inspector = KnowledgePageDef.fragment((h, model: KnowledgePageModel) => {
  const { record } = model;
  if (model.loading) return Notice(h, "Loading the knowledge record…");
  if (model.recordError) return Notice(h, model.recordError, true);
  if (!record) return Notice(h, "Select a function, data target, type, or game concept.");
  const { subject } = record;
  const order = Object.keys(FACT_LABELS);
  const facts = Object.entries(record.facts).sort(([a], [b]) => order.indexOf(a) - order.indexOf(b));
  const aliases = model.index.aliases;
  const proposedName = record.facts.inferred_name;
  return h.section.class("kb-inspector kb-inspector-panel").attr("aria-label", "Selected knowledge").children(
    h.header.class("kb-record-header").children(
      h.span.class("kb-eyebrow").children(`${subject.subjectKind === "target" ? "Target" : "Entity"} / ${pretty(subject.kind)}`),
      h.span.class("kb-canonical-label").children("Canonical name"),
      h.h2.children(label(subject)),
      proposedName
        ? h.div.class("kb-proposed").children(
          "Proposed name · hypothesis ",
          h.strong.children(proposedName.value),
          h.span.class("kb-proposal-confidence").children(proposalConfidence(proposedName.confidence)),
          h.small.class("kb-proposal-explainer").children("A possible name, not a confirmed identity. Low-confidence proposals remain visible."),
        )
        : null,
      h.div.class("kb-record-meta").children(
        h.span.children(`${facts.length} facts`),
        h.span.children(`${record.links.length} relationships`),
        record.target_status?.match_pct != null ? h.span.class("kb-matched").children(`${String(record.target_status.match_pct)}% matched`) : null,
      ),
    ),
    h.div.class("kb-record-tabs").attr("role", "tablist").attr("aria-label", "Knowledge details").children(
      INSPECTOR_TABS.map(([id, name]) =>
        h.button.key(id).attr("role", "tab").attr("aria-selected", model.tab === id ? "true" : "false").on("click", M.ClickedTab({ tab: id })).children(name)
      ),
    ),
    h.div.class("kb-record-body").children(
      model.tab === "facts" ? OverviewTab(h, model, record, facts, aliases) : null,
      model.tab === "relations" ? RelationsTab(h, model, record) : null,
      model.tab === "identity" ? IdentityTab(h, record) : null,
      model.tab === "history" ? HistoryTab(h, record) : null,
    ),
  );
});

type H = Parameters<Parameters<typeof KnowledgePageDef.fragment>[0]>[0];

const RelationButton = (h: H, link: KnowledgeRecordResponse["links"][number], caption: string, proposed: string | undefined) =>
  h.button.class("kb-relation").on("click", M.ClickedSubject({ subject: link.other })).children(
    h.small.children(caption),
    h.strong.children(label(link.other)),
    proposed ? h.span.class("kb-alias").children(`Proposed: ${proposed}`) : null,
    h.p.children(link.why),
  );

const OverviewTab = (h: H, model: KnowledgePageModel, record: KnowledgeRecordResponse, facts: Array<[string, KnowledgeFact]>, aliases: Readonly<Record<string, string>>) => {
  const { subject } = record;
  const selected = model.selected;
  const entityChildren = model.index.entities.filter((e) =>
    selected?.subjectKind === "target" ? e.locator.startsWith(`${selected.stableKey}#`) : selected?.subjectKind === "entity" ? e.parent === selected.locator : false
  );
  const unit = model.unit;
  const ownedTargets = selected?.subjectKind === "entity" && selected.kind === "translation_unit" ? unit?.targets ?? [] : [];
  return [
    h.div.key("identity").class("kb-overview-identity").children(
      h.code.children(aliasKey(subject)),
      !record.facts.inferred_name ? h.p.class("kb-muted").children("No proposed name recorded. The displayed name is canonical.") : null,
      h.p.class("kb-muted").children("Knowledge below contains recorded interpretations and confidence scores, not canonical source declarations."),
    ),
    h.details.key("members").class("kb-members").children(
      h.summary.children(`${ownedTargets.length ? "Functions and data" : "Members and parameters"} · ${ownedTargets.length + entityChildren.length}`),
      h.div.class("kb-subject-list").children(
        unit
          ? ownedTargets.map((t) =>
            h.button.key(t.stable_key).on("click", M.ClickedSubject({ subject: asTarget(unit.unit, t) })).children(
              h.small.children(`${t.kind} · ${t.fact_count} facts`),
              h.strong.children(t.symbol ?? ""),
              h.span.class(aliases[t.stable_key] ? "kb-alias" : "kb-muted").children(aliases[t.stable_key] ? `Proposed: ${aliases[t.stable_key]}` : "No proposed name"),
            )
          )
          : null,
        entityChildren.map((e) =>
          h.button.key(e.id).on("click", M.ClickedSubject({ subject: { subjectKind: "entity", ...e, identityStatus: "active" } })).children(
            h.small.children(pretty(e.kind)),
            h.strong.children(e.locator.split("#").at(-1) ?? ""),
            h.span.class(aliases[e.locator] ? "kb-alias" : "kb-muted").children(aliases[e.locator] ? `Proposed: ${aliases[e.locator]}` : "No proposed name"),
          )
        ),
      ),
    ),
    h.div.key("heading").class("kb-overview-heading").children("Collected knowledge"),
    ...(facts.length
      ? facts.map(([type, fact]) => FactView(h, model, type, fact).key(fact.id))
      : [Notice(h, "No facts have been recorded for this subject yet. Its identity and history are still available.").key("no-facts")]),
    h.details.key(`related:${subject.id}`).class("kb-members").children(
      h.summary.children(`Related knowledge · ${record.links.length}`),
      record.links.slice(0, model.relatedLimit).map((link) =>
        RelationButton(h, link, `${pretty(link.role)} · ${pretty(link.other.kind)}`, aliases[aliasKey(link.other)]).key(link.direction + link.id)
      ),
      record.links.length > model.relatedLimit ? h.button.key("more").class("kb-more").on("click", M.ClickedMoreRelated()).children("Show more relationships") : null,
    ),
  ];
};

const FactView = (h: H, model: KnowledgePageModel, type: string, fact: KnowledgeFact) => {
  const open = model.openFacts.includes(fact.id);
  return h.details.class("kb-fact").children(
    h.summary.class("kb-fact-label").children(
      h.h3.children(FACT_LABELS[type] ?? pretty(type)),
      h.span.class(fact.confidence < 0.7 ? "uncertain" : "").attr("title", "Recorded confidence, not a guarantee of correctness").children(`${Math.round(fact.confidence * 100)}% confidence`),
    ),
    h.div.class(`kb-fact-value ${type === "inferred_name" || type === "inferred_type" ? "mono" : ""}`).children(fact.value),
    type === "inferred_name" ? h.small.class("kb-muted").children("A hypothesis for reading; the canonical symbol is unchanged.") : null,
    h.button.class("kb-text-button").attr("aria-expanded", open ? "true" : "false").on("click", M.ClickedReasoning({ factId: fact.id })).children(
      `${open ? "Hide reasoning & sources" : "Reasoning & sources"} `,
      h.span.children(String(fact.evidence.length)),
    ),
    open
      ? h.div.class("kb-fact-proof").children(
        fact.rationale ? h.p.children(fact.rationale) : null,
        fact.evidence.map((e, i) =>
          h.button.key(e.id).class("kb-evidence-link").on("click", M.ClickedEvidence({ evidence: e })).children(
            h.span.children(String(i + 1).padStart(2, "0")),
            h.div.children(h.strong.children(pretty(e.kind)), h.small.children(e.why || e.locator)),
            h.span.children("↗"),
          )
        ),
        h.small.class("kb-muted").children(`Updated ${date(fact.updated_at)}`),
      )
      : null,
  );
};

const RelationsTab = (h: H, model: KnowledgePageModel, record: KnowledgeRecordResponse) => [
  h.p.key("help").class("kb-help").children("Follow a relationship to inspect the connected record. These are recorded knowledge links, not a complete call graph."),
  ...record.links.slice(0, model.relatedLimit).map((link) =>
    RelationButton(h, link, `${link.direction === "incoming" ? "←" : "→"} ${pretty(link.role)} · ${pretty(link.other.kind)}`, undefined).key(`${link.direction}:${link.id}`)
  ),
  !record.links.length ? Notice(h, "No relationships recorded.").key("none") : null,
  record.links.length > model.relatedLimit
    ? h.button.key("more").class("kb-more").on("click", M.ClickedMoreRelated()).children(`Show more relationships · ${record.links.length - model.relatedLimit} remaining`)
    : null,
];

const IdentityTab = (h: H, record: KnowledgeRecordResponse) => {
  const { subject } = record;
  return [
    h.div.key("definition").class("kb-definition").children(h.h3.children("What is this?"), h.p.children(identityExplanation(subject))),
    h.dl.key("identity").class("kb-identity").children(
      h.dt.children("Canonical identity"),
      h.dd.children(aliasKey(subject)),
      h.dt.children("Status"),
      h.dd.children(pretty(subject.identityStatus || "current")),
      subject.subjectKind === "target"
        ? [h.dt.key("unit-label").children("Translation unit"), h.dd.key("unit").children(subject.unit), h.dt.key("address-label").children("Address"), h.dd.key("address").children(subject.address ?? "Not recorded")]
        : null,
      h.dt.children("Last librarian review"),
      h.dd.children(record.indexed_at ? date(record.indexed_at) : "Not yet reviewed"),
    ),
  ];
};

const HistoryTab = (h: H, record: KnowledgeRecordResponse) => [
  h.p.key("help").class("kb-help").children(
    `${record.ledger.total_count} historical entries. ${record.ledger.total_count > record.ledger.entries.length ? `The API supplies the latest ${record.ledger.entries.length}.` : ""}`,
  ),
  ...record.ledger.entries.map((entry) =>
    h.article.key(`${entry.type}:${entry.id}`).class("kb-history").children(
      h.small.children(`${date(entry.timestamp)} · ${pretty(entry.type)}`),
      h.p.children(entry.type === "submission" ? entry.description : entry.summary),
      entry.type === "pull_request"
        ? h.a.attr("href", `https://github.com/doldecomp/melee/pull/${entry.prRef.match(/\d+$/)?.[0] ?? ""}`).attr("target", "_blank").attr("rel", "noreferrer").children(`${entry.prRef} ↗`)
        : null,
    )
  ),
  !record.ledger.entries.length ? Notice(h, "No history recorded.").key("none") : null,
];

const EvidenceDialog = (h: H, model: KnowledgePageModel, evidence: KnowledgeEvidence) => {
  const codeEvidence = CODE_EVIDENCE.exec(evidence.locator);
  const manifest = model.manifest;
  const citedPath = codeEvidence?.[2] ?? "";
  const citedLine = codeEvidence?.[3] ?? "";
  return h.div
    .class("kb-evidence-modal")
    .attr("role", "dialog")
    .attr("aria-modal", "true")
    .attr("aria-label", "Evidence details")
    .on("keydown", ({ key }) => (key === "Escape" ? M.PressedEvidenceEscape() : undefined))
    .onMount(TrapEvidenceFocus().pipe(Mount.map(() => Component.noop)))
    .children(
      h.button.class("kb-modal-scrim").attr("aria-label", "Close evidence").on("click", M.ClickedCloseEvidence()),
      h.section.class("kb-evidence-sheet").children(
        h.div.class("kb-panel-heading").children(
          h.strong.children(`${pretty(evidence.kind)} evidence`),
          h.button.ref(CloseEvidenceButton).class("kb-icon-button").attr("aria-label", "Close evidence details").on("click", M.ClickedCloseEvidence()).children("×"),
        ),
        h.h2.children("Why this supports the claim"),
        h.p.children(evidence.why || "No additional explanation recorded."),
        h.code.class("kb-evidence-locator").children(evidence.locator),
        h.small.class("kb-muted").children(`Captured ${date(evidence.captured_at)}`),
        h.div.class("kb-evidence-actions").children(
          h.button.on("click", M.ClickedCopyEvidence()).children(model.copied ? "Copied" : "Copy reference"),
          codeEvidence
            ? h.button
              .on("click", M.ClickedOpenCitedSource({ path: citedPath, line: Number(citedLine) }))
              .disabled(!manifest?.files.some((f) => f.path === citedPath))
              .children(`Open current source at line ${citedLine}`)
            : null,
        ),
        codeEvidence
          ? h.p.class("kb-help").children(`Citation revision: ${codeEvidence[1]}. The source reader shows snapshot ${manifest?.revision.slice(0, 10)}; changed lines may differ.`)
          : h.p.class("kb-help").children("This is the stored citation and its rationale. Copy its reference to resolve the complete archival record with the knowledge tools."),
      ),
    );
};

export const KnowledgePage = KnowledgePageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(LoadKnowledgeIndex.layer, LoadManifest.layer, LoadSourceFile.layer, LoadUnitTargets.layer, LoadKnowledgeRecord.layer, WriteClipboard.layer).pipe(
      Layer.provide(KnowledgeSource.layer),
    ),
  ),
);
