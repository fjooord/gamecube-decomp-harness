/** The effective worker prompt the accepted standards render to, as numbered XML lines, with Copy XML. */
import type { Html } from "@effect/ui/html";
import { Button, PanelHeader } from "@/components/primitives";
import { Check, Copy } from "@/icons";
import { num, type StandardsPayload } from "@/lib/format";

const isXmlLine = (line: string): boolean => /^<\/?[A-Za-z0-9_:-]+(?:\s[^>]*)?>$/.test(line.trim());

/** The line cut into plain text and `inline code` spans. */
const inlineSegments = (value: string): Array<{ readonly text: string; readonly codeAt: number | null }> => {
  const segments: Array<{ text: string; codeAt: number | null }> = [];
  let lastIndex = 0;
  for (const match of value.matchAll(/`([^`]+)`/g)) {
    const index = match.index ?? 0;
    if (index > lastIndex) segments.push({ text: value.slice(lastIndex, index), codeAt: null });
    segments.push({ text: match[1] ?? "", codeAt: index });
    lastIndex = index + match[0].length;
  }
  if (lastIndex < value.length) segments.push({ text: value.slice(lastIndex), codeAt: null });
  return segments;
};

const InlineCode = <M>(h: Html.H<M>, value: string) =>
  inlineSegments(value).map(({ codeAt, text }) => (codeAt === null ? text : h.code.key(`code-${codeAt}`).class("ev-inline-code").children(text)));

const PromptXmlViewer = <M>(h: Html.H<M>, xml: string) => {
  if (!xml.trim()) return h.p.class("m-0 text-xs text-faint").children("(no rendered XML)");
  return h.div.class("effective-viewer").children(
    h.article.class("ev-rendered").children(
      xml.split(/\r\n|\r|\n/).map((line, index) => {
        const lineNumber = index + 1;
        const trimmed = line.trim();
        const kind = !trimmed ? " ev-line-blank" : isXmlLine(trimmed) ? " ev-line-xml" : /^#{1,6}\s/.test(trimmed) ? " ev-line-heading" : "";
        return h.div.key(String(lineNumber)).class(`ev-line${kind}`).children(
          h.div.class("ev-line-number").children(String(lineNumber)),
          h.div.class("ev-line-content").children(trimmed ? InlineCode(h, line) : " "),
        );
      }),
    ),
  );
};

export const EffectivePreview = <M>(h: Html.H<M>, { copied, onCopy, payload }: {
  readonly copied: boolean;
  readonly onCopy: M;
  readonly payload: StandardsPayload | null;
}) => {
  if (!payload) return null;
  const accepted = payload.records.filter((record) => record.status === "accepted" && record.workerFacing !== false);
  const canonicalExamples = accepted.filter((record) => record.canonicalExample).length;
  return h.section.class("border border-line bg-panel p-4 ").children(
    PanelHeader(h, {
      title: [
        "Effective Prompt ",
        h.span.class("font-normal text-dim").children(
          `— ${num(accepted.length)} accepted standard${accepted.length === 1 ? "" : "s"}, ${num(canonicalExamples)} canonical example${canonicalExamples === 1 ? "" : "s"} injected`,
        ),
      ],
      right: Button(h, {
        children: copied ? "Copied" : "Copy XML",
        icon: copied ? Check(h, { size: 13 }) : Copy(h, { size: 13 }),
        onClick: onCopy,
        title: "Copy the rendered XML to the clipboard.",
        type: "button",
      }),
    }),
    h.div.class("mt-3").children(PromptXmlViewer(h, payload.effectiveXml || "")),
  );
};
