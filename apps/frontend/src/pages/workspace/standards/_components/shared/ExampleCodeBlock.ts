/** A bad or good code example with line numbers and C-ish token colors. */
import type { Html } from "@effect/ui/html";
import { num } from "@/lib/format";

const TOKEN_PATTERN =
  /("(?:\\.|[^"\\])*")|(\/\*.*?\*\/|\/\/.*$)|(#[A-Za-z_]\w*)|\b(static|extern|const|volatile|inline|void|for|while|do|if|else|switch|case|break|return|sizeof)\b|\b(s8|u8|s16|u16|s32|u32|s64|u64|f32|f64|bool|HSD_JObj|HSD_GObj|Vec3)\b|\b(0x[0-9A-Fa-f]+|\d+(?:\.\d+)?F?)\b|(\.\.\.)/g;

const tokenClass = (match: RegExpMatchArray): string => {
  const [, stringToken, commentToken, preprocToken, keywordToken, typeToken, numberToken, ellipsisToken] = match;
  return stringToken
    ? "cb-string-token"
    : commentToken
    ? "cb-comment-token"
    : preprocToken
    ? "cb-preproc-token"
    : keywordToken
    ? "cb-keyword-token"
    : typeToken
    ? "cb-type-token"
    : numberToken
    ? "cb-number-token"
    : ellipsisToken
    ? "cb-ellipsis-token"
    : "";
};

/** The line cut into plain text and tokens, each token with its class. */
const codeSegments = (line: string): Array<{ readonly text: string; readonly token: { readonly at: number; readonly className: string } | null }> => {
  const segments: Array<{ text: string; token: { at: number; className: string } | null }> = [];
  let lastIndex = 0;
  for (const match of line.matchAll(TOKEN_PATTERN)) {
    const index = match.index ?? 0;
    if (index > lastIndex) segments.push({ text: line.slice(lastIndex, index), token: null });
    segments.push({ text: match[0], token: { at: index, className: tokenClass(match) } });
    lastIndex = index + match[0].length;
  }
  if (lastIndex < line.length) segments.push({ text: line.slice(lastIndex), token: null });
  return segments;
};

const CodeSyntax = <M>(h: Html.H<M>, line: string) =>
  codeSegments(line).map(({ text, token }) => (token ? h.span.key(String(token.at)).class(token.className).children(text) : text));

export const ExampleCodeBlock = <M>(h: Html.H<M>, { label, value }: { readonly label: string; readonly value: string }) => {
  const text = value ?? "";
  const lines = text.length ? text.split(/\r\n|\r|\n/) : [""];
  const digits = String(lines.length).length;
  const variant = /^(fix|good|preferred)$/i.test(label) ? "fix" : "flag";
  return h.div.class(`example-code example-code-${variant}`).children(
    h.div.class("example-code-header").children(
      h.span.class("example-code-label").children(label),
      h.span.class("example-code-count").children(`${num(lines.length)} lines`),
    ),
    h.div.class("code-block overflow-x-auto").children(
      h.div.class("font-mono text-[12px] leading-[1.5]").children(
        lines.map((line, index) => {
          const lineNumber = index + 1;
          const isComment = /^\s*(\/\/|\/\*|\*(?:[ /]|$)|;)/.test(line);
          return h.div.key(String(lineNumber)).class("cb-line").style({ gridTemplateColumns: `calc(${digits}ch + 1.5rem) minmax(0,1fr)` }).children(
            h.span.class("cb-gutter").children(String(lineNumber)),
            h.span.class(`cb-content${isComment ? " cb-comment" : ""}`).children(line ? CodeSyntax(h, line) : "\u00a0"),
          );
        }),
      ),
    ),
  );
};
