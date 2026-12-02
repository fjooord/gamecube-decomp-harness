/**
 * One source file, read-only, with canonical or proposed names. Only the
 * lines in view (plus a margin) are drawn: a Mount reports the scroll
 * position and the height of the code pane, and scrolls it to a line the
 * browser jumps to or Find next finds. A known symbol is a button that
 * opens its knowledge.
 */
import { Mount, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Queue, Schema, Stream } from "effect";
import { codeLines, proposalConfidence, targetFromKey, type CodeToken, type SourceFileView } from "../browser-model";
import { Notice, number, SourceFileViewValue, SubjectValue } from "../_lib";

const LINE_HEIGHT = 21;

const SourceReaderProps = Schema.Struct({
  source: Schema.NullOr(SourceFileViewValue),
  error: Schema.String,
  /** The stable key of the selected target, whose symbols show as active. */
  activeKey: Schema.NullOr(Schema.String),
  /** The line the browser jumped to; 0 for none. */
  jumpLine: Schema.Number,
});

const SourceReaderModel = Schema.Struct({
  proposed: Schema.Boolean,
  find: Schema.String,
  /** The index of the last line Find next matched; -1 before the first. */
  lastMatch: Schema.Number,
  /** Counts the finds, so a find of the same line scrolls to it again. */
  findSeq: Schema.Number,
  scrollTop: Schema.Number,
  viewportHeight: Schema.Number,
});

export const SourceReaderMessage = UiSchema.TaggedEnum({
  ClickedCanonical: {},
  ClickedProposed: {},
  UpdatedFind: { find: Schema.String },
  SubmittedFind: {},
  ClickedSymbol: { key: Schema.String },
  ScrolledCode: { scrollTop: Schema.Number, height: Schema.Number },
});

export const SourceReaderEvents = UiSchema.TaggedEnum({
  RequestedSubject: { subject: SubjectValue },
  RequestedLine: { line: Schema.Number },
});

const M = SourceReaderMessage;

/** Where the code pane should scroll: the jumped-to line, and the line of each find. */
export interface ScrollTarget {
  readonly jumpLine: number;
  readonly findSeq: number;
  readonly findLine: number;
}

export interface CodeViewport {
  readonly scrollTop: number;
  readonly height: number;
}

/**
 * The code pane's scroll position and height, at the start and after each
 * scroll or resize. The pane scrolls to a new jump line, and to each find.
 */
export const codeViewport = (node: HTMLElement, first: ScrollTarget, changes: Stream.Stream<ScrollTarget>): Stream.Stream<CodeViewport> =>
  Stream.callback<CodeViewport>((queue) =>
    Effect.gen(function*() {
      let last: ScrollTarget | null = null;
      const apply = (target: ScrollTarget) => {
        if (target.jumpLine && target.jumpLine !== last?.jumpLine) node.scrollTop = Math.max(0, (target.jumpLine - 3) * LINE_HEIGHT);
        if (last !== null && target.findSeq !== last.findSeq) node.scrollTop = Math.max(0, (target.findLine - 3) * LINE_HEIGHT);
        last = target;
      };
      const report = () => Queue.offerUnsafe(queue, { scrollTop: node.scrollTop, height: node.clientHeight });
      apply(first);
      report();
      const Observer = node.ownerDocument.defaultView?.ResizeObserver;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          node.addEventListener("scroll", report);
          const observer = Observer ? new Observer(report) : null;
          observer?.observe(node);
          return observer;
        }),
        (observer) =>
          Effect.sync(() => {
            node.removeEventListener("scroll", report);
            observer?.disconnect();
          }),
      );
      yield* Stream.runForEach(changes, (target) => Effect.sync(() => apply(target))).pipe(Effect.forkScoped);
    }));

const TrackCodeViewport = Mount.makeStream(
  "TrackCodeViewport",
  { args: { jumpLine: Schema.Number, findSeq: Schema.Number, findLine: Schema.Number } },
  (node: HTMLElement, args, changes) => codeViewport(node, args, changes),
);

/** The tokenized lines of each file view, per naming, by identity (React memoized them). */
const linesBySource = new WeakMap<SourceFileView, { canonical?: Array<Array<CodeToken>>; proposed?: Array<Array<CodeToken>> }>();
const linesOf = (source: SourceFileView, proposed: boolean): Array<Array<CodeToken>> => {
  const cached = linesBySource.get(source) ?? {};
  const key = proposed ? "proposed" : "canonical";
  const found = cached[key];
  if (found) return found;
  const lines = codeLines(proposed ? source.rendered : source.canonical, source.symbols, proposed);
  linesBySource.set(source, { ...cached, [key]: lines });
  return lines;
};

const widthOf = (lines: ReadonlyArray<ReadonlyArray<CodeToken>>): number =>
  Math.max(80, ...lines.map((line) => line.reduce((n, t) => n + t.text.replaceAll("\t", "    ").length, 0)));

/** The index of the next line holding the text after `after`, wrapping round; -1 for none. */
export const nextMatch = (lines: ReadonlyArray<ReadonlyArray<CodeToken>>, find: string, after: number): number => {
  const lower = find.toLowerCase();
  const texts = lines.map((line) => line.map((t) => t.text).join("").toLowerCase());
  const match = texts.findIndex((line, i) => i > after && line.includes(lower));
  return match >= 0 ? match : texts.findIndex((line) => line.includes(lower));
};

const SourceReaderDef = Html.component({
  name: "SourceReader",
  props: SourceReaderProps,
  model: SourceReaderModel,
  message: SourceReaderMessage,
  events: SourceReaderEvents,
});

export const SourceReader = SourceReaderDef.make({
  init: () => ({ proposed: true, find: "", lastMatch: -1, findSeq: 0, scrollTop: 0, viewportHeight: 800 }),
  update: {
    ClickedCanonical: ($) => $.evolve({ proposed: false }),
    ClickedProposed: ($) => $.evolve({ proposed: true }),
    UpdatedFind: ($, { find }) => $.evolve({ find, lastMatch: -1 }),
    SubmittedFind: ($) => {
      const source = $.props.source;
      if (!$.model.find.trim() || !source) return $.model;
      const match = nextMatch(linesOf(source, $.model.proposed), $.model.find, $.model.lastMatch);
      if (match < 0) return $.model;
      return $.evolve({ lastMatch: match, findSeq: (n) => n + 1 }).emit(SourceReaderEvents.RequestedLine({ line: match + 1 }));
    },
    ClickedSymbol: ($, { key }) =>
      $.emit(SourceReaderEvents.RequestedLine({ line: 0 })).emit(SourceReaderEvents.RequestedSubject({ subject: targetFromKey(key) })),
    ScrolledCode: ($, { height, scrollTop }) => $.evolve({ scrollTop, viewportHeight: height }),
  },
  view: (h, model) => {
    const { activeKey, error, jumpLine, source } = h.props;
    if (error) return Notice(h, error, true);
    if (!source) return Notice(h, "Loading source…");
    const lines = linesOf(source, model.proposed);
    const start = Math.max(0, Math.floor(model.scrollTop / LINE_HEIGHT) - 30);
    const end = Math.min(lines.length, start + Math.ceil(model.viewportHeight / LINE_HEIGHT) + 60);
    const shown = lines.slice(start, end);
    return h.section.class("kb-source").attr("aria-label", "Source reader").children(
      h.div.class("kb-source-toolbar").children(
        h.div.children(
          h.span.class("kb-small-label").children(source.path.endsWith(".h") ? "Header" : "C source"),
          h.strong.children(source.path.split("/").at(-1) ?? ""),
        ),
        h.div.class("kb-toggle").attr("aria-label", "Source naming").children(
          h.button.attr("aria-pressed", model.proposed ? "false" : "true").on("click", M.ClickedCanonical()).children("Canonical"),
          h.button.attr("aria-pressed", model.proposed ? "true" : "false").on("click", M.ClickedProposed()).children("Proposed names"),
        ),
      ),
      h.div.class("kb-name-legend").children(h.span.children("Canonical identifier"), h.span.class("kb-alias").children("Proposed name · hover for confidence")),
      h.form.class("kb-find").on("submit", M.SubmittedFind()).children(
        h.input.attr("aria-label", "Find in source").attr("placeholder", "Find in this file…").value(model.find).on("input", ({ value }) => M.UpdatedFind({ find: value })),
        h.button.attr("type", "submit").children("Find next"),
        h.span.children(`${number(lines.length)} lines`),
      ),
      h.div
        .class("kb-code-scroll")
        .attr("tabindex", "0")
        .attr("aria-label", "Scrollable source file")
        .onMount(TrackCodeViewport({ jumpLine, findSeq: model.findSeq, findLine: model.lastMatch + 1 }).pipe(
          Mount.map(({ height, scrollTop }) => M.ScrolledCode({ scrollTop, height })),
        ))
        .children(
          h.pre.class("kb-code").style({ height: `${lines.length * LINE_HEIGHT}px`, padding: "0", minWidth: `calc(${widthOf(lines)}ch + 80px)`, position: "relative" }).children(
            h.div.style({ position: "absolute", top: `${start * LINE_HEIGHT}px`, left: "0", right: "0" }).children(
              shown.map((tokens, i) => {
                const n = start + i + 1;
                return h.div.key(String(n)).attr("data-line", String(n)).class(`kb-code-line ${n === jumpLine ? "jump-line" : ""}`).children(
                  h.span.class("kb-line-number").children(String(n)),
                  h.code.children(tokens.map((token, j) => CodeTokenView(h, token, activeKey).key(String(j)))),
                );
              }),
            ),
          ),
        ),
      h.div.class("kb-pagination").children(
        h.span.children(`${number(lines.length)} lines · Read-only`),
        h.span.children(model.proposed ? "Proposed names" : "Canonical names"),
      ),
    );
  },
});

const CodeTokenView = (h: Html.H<typeof SourceReaderMessage.Type>, token: CodeToken, activeKey: string | null) => {
  if (!token.subject) return h.span.class(`kb-token-${token.tone}`).children(token.text);
  const proposed = token.text !== token.canonical;
  const canonical = token.canonical ?? "";
  return h.button
    .class(`kb-code-symbol ${proposed ? "is-proposed" : "is-canonical"} ${token.subject === activeKey ? "active" : ""}`)
    .attr("title", `${proposed ? `Proposed: ${token.text} · ${proposalConfidence(token.confidence)} · Canonical: ` : "Canonical: "}${canonical} · Open knowledge`)
    .on("click", M.ClickedSymbol({ key: token.subject }))
    .children(token.text);
};
