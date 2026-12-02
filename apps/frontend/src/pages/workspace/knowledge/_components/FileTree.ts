/** The source files as a folder tree, with a filter. The folders of the selected file open. */
import { Subscription, UiSchema, type View } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema, Stream } from "effect";
import type { SourceFile } from "../browser-model";
import { AliasesValue, Notice, SourceFileValue } from "../_lib";

const FileTreeProps = Schema.Struct({
  aliases: AliasesValue,
  files: Schema.Array(SourceFileValue),
  selected: Schema.String,
});

export const FileTreeMessage = UiSchema.TaggedEnum({
  ChangedSelectedFile: { path: Schema.String },
  UpdatedFilter: { filter: Schema.String },
  ClickedFolder: { path: Schema.String },
  ClickedFile: { file: SourceFileValue },
});

export const FileTreeEvents = UiSchema.TaggedEnum({ RequestedFile: { file: SourceFileValue } });

const M = FileTreeMessage;

/** The folders above a path: `a/b/c.c` gives `a` and `a/b`. */
const ancestors = (path: string): Array<string> => {
  const parts = path.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
};

const FileTreeDef = Html.component({
  name: "FileTree",
  props: FileTreeProps,
  model: Schema.Struct({ filter: Schema.String, expanded: Schema.Array(Schema.String) }),
  message: FileTreeMessage,
  events: FileTreeEvents,
});

export const FileTree = FileTreeDef.make({
  init: () => ({ filter: "", expanded: ["src", "src/melee", "src/melee/cm"] }),
  update: {
    ChangedSelectedFile: ($, { path }) => $.evolve({ expanded: (current) => [...new Set([...current, ...ancestors(path)])] }),
    UpdatedFilter: ($, { filter }) => $.evolve({ filter }),
    ClickedFolder: ($, { path }) => $.evolve({ expanded: (current) => (current.includes(path) ? current.filter((item) => item !== path) : [...current, path]) }),
    ClickedFile: ($, { file }) => $.emit(FileTreeEvents.RequestedFile({ file })),
  },
  subscriptions: ($) => [
    Subscription.make("selectedFile", $.props.selected, (path) => Stream.make(M.ChangedSelectedFile({ path }))),
  ],
  view: (h, model) => {
    const { aliases, files, selected } = h.props;
    const filter = model.filter;
    const visible = files.filter((f) => f.path.toLowerCase().includes(filter.toLowerCase()));
    return h.div.class("contents").children(
      h.div.class("kb-panel-heading").children(h.strong.children("EXPLORER"), h.span.children(`${files.length} files`)),
      h.input.class("kb-tree-filter").attr("aria-label", "Filter files").attr("placeholder", "Filter files").value(filter).on("input", ({ value }) => M.UpdatedFilter({ filter: value })),
      h.nav.class("kb-tree").attr("aria-label", "Source files").children(
        Branch(h, { aliases, depth: 0, expanded: model.expanded, filter, prefix: "", selected, visible }),
        !visible.length ? Notice(h, "No matching files.") : null,
      ),
    );
  },
});

interface BranchOptions {
  readonly aliases: Readonly<Record<string, string>>;
  readonly depth: number;
  readonly expanded: ReadonlyArray<string>;
  readonly filter: string;
  readonly prefix: string;
  readonly selected: string;
  readonly visible: ReadonlyArray<SourceFile>;
}

/** One folder's entries: its folders, then its files, each by name. */
type Row = View.Content<typeof FileTreeMessage.Type, never>;

const Branch = (h: Html.H<typeof FileTreeMessage.Type>, options: BranchOptions): Array<Row> => {
  const children = new Map<string, SourceFile | null>();
  for (const file of options.visible) {
    if (!file.path.startsWith(options.prefix)) continue;
    const rest = file.path.slice(options.prefix.length);
    const slash = rest.indexOf("/");
    children.set(slash < 0 ? rest : rest.slice(0, slash), slash < 0 ? file : null);
  }
  return [...children]
    .sort(([a, af], [b, bf]) => Number(!!af) - Number(!!bf) || a.localeCompare(b))
    .map(([name, file]) => (file ? FileRow(h, options, name, file) : FolderRow(h, options, name)));
};

const rowIndent = (depth: number) => ({ paddingLeft: `${12 + depth * 14}px` });

const FileRow = (h: Html.H<typeof FileTreeMessage.Type>, options: BranchOptions, name: string, file: SourceFile): Row => {
  const path = options.prefix + name;
  const proposed = options.aliases[path];
  return h.button
    .key(path)
    .class(`kb-tree-row ${options.selected === path ? "selected" : ""}`)
    .style(rowIndent(options.depth))
    .attr("title", path)
    .attr("aria-current", options.selected === path ? "page" : undefined)
    .on("click", M.ClickedFile({ file }))
    .children(
      h.span.class("kb-tree-file-icon").children(name.endsWith(".h") ? "h" : "c"),
      h.span.children(name, proposed ? h.small.class("kb-alias").children(` → ${proposed} `, h.em.children("proposed")) : null),
    );
};

const FolderRow = (h: Html.H<typeof FileTreeMessage.Type>, options: BranchOptions, name: string): Row => {
  const path = options.prefix + name;
  const open = !!options.filter || options.expanded.includes(path);
  return h.div.key(path).children(
    h.button.class("kb-tree-row kb-tree-folder").style(rowIndent(options.depth)).attr("aria-expanded", open ? "true" : "false").on("click", M.ClickedFolder({ path })).children(
      h.span.children(open ? "⌄" : "›"),
      h.span.children(name),
    ),
    open ? Branch(h, { ...options, depth: options.depth + 1, prefix: `${path}/` }) : null,
  );
};
