// generated from src/pages/workspace/standards/_components/RenderedStandardsPanel/PromptXmlViewer.tsx@6eefa34a00eb40f9228d3b32782814e775485ad48224a8c32e5885d76fe2846c
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"

// A React child as an Effect UI child: a number is text, a boolean renders nothing, and nested lists are flattened.
type ViewFlat<T> = T extends ReadonlyArray<infer U> ? ViewFlat<U> : T
type ViewChild<T> = T extends number ? string : T extends boolean ? undefined : T extends ReadonlyArray<infer U> ? Array<ViewFlat<ViewChild<U>>> : T
const viewChild = <T>(value: T): ViewChild<T> =>
  (Array.isArray(value)
    ? value.flat(Infinity).map(viewChild)
    : typeof value === "number"
    ? String(value)
    : typeof value === "boolean"
    ? undefined
    : value) as ViewChild<T>

// A React attribute value: null, undefined and booleans leave the attribute out.
const viewAttr = (value: unknown): string | undefined =>
  value === null || value === undefined || typeof value === "boolean" ? undefined : String(value)

function isXmlLine(line: string): boolean {
  return /^<\/?[A-Za-z0-9_:-]+(?:\s[^>]*)?>$/.test(line.trim());
}

function renderInlineCode<M>(h: Html.H<M>, value: string, keyPrefix: string): View.Input<M>[] {
  const nodes: View.Input<M>[] = [];
  const pattern = /`([^`]+)`/g;
  let lastIndex = 0;
  for (const match of value.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > lastIndex) nodes.push(value.slice(lastIndex, index));
    nodes.push(
      h.code.class("ev-inline-code").key(String(`${keyPrefix}-code-${index}`)).children(viewChild(match[1])),
    );
    lastIndex = index + match[0].length;
  }
  if (lastIndex < value.length) nodes.push(value.slice(lastIndex));
  return nodes;
}

export const PromptXmlViewer = <M>(h: Html.H<M>, { xml }: { xml: string }) => {
  if (!xml.trim()) {
    return h.p.class("m-0 text-xs text-faint").children("(no rendered XML)");
  }
  const lines = xml.split(/\r\n|\r|\n/);
  return (
    h.div.class("effective-viewer").children(h.article.class("ev-rendered").children(viewChild(lines.map((line, index) => {
          const lineNumber = index + 1;
          const trimmed = line.trim();
          let className = "ev-line";
          let content: View.Input<M> = renderInlineCode(h, line, `ev-${lineNumber}`);
          if (!trimmed) {
            className += " ev-line-blank";
            content = "\u00a0";
          } else if (isXmlLine(trimmed)) {
            className += " ev-line-xml";
          } else if (/^#{1,6}\s/.test(trimmed)) {
            className += " ev-line-heading";
          }
          return (
            h.div.class(viewAttr(className)).key(String(lineNumber)).children(h.div.class("ev-line-number").children(viewChild(lineNumber)), h.div.class("ev-line-content").children(viewChild(content)))
          );
        }))))
  );
}
