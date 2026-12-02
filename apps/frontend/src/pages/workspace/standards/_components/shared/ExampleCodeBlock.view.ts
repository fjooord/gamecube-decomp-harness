// generated from src/pages/workspace/standards/_components/shared/ExampleCodeBlock.tsx@9feacfad5f40ff9d55871327ad4d4e29bb736c327dd7339c07cbf4649dc5b7f1
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { num } from "@/lib/format"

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

// React's style rule: a number gets px, except on a unitless property, and an empty value is left out.
const unitless = new Set(["animationIterationCount","aspectRatio","borderImageOutset","borderImageSlice","borderImageWidth","boxFlex","boxFlexGroup","boxOrdinalGroup","columnCount","columns","flex","flexGrow","flexPositive","flexShrink","flexNegative","flexOrder","gridArea","gridRow","gridRowEnd","gridRowSpan","gridRowStart","gridColumn","gridColumnEnd","gridColumnSpan","gridColumnStart","fontWeight","lineClamp","lineHeight","opacity","order","orphans","scale","tabSize","widows","zIndex","zoom","fillOpacity","floodOpacity","stopOpacity","strokeDasharray","strokeDashoffset","strokeMiterlimit","strokeOpacity","strokeWidth"])
const viewStyle = (style: object | null | undefined): Html.Style => {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(style ?? {})) {
    if (value === null || value === undefined || typeof value === "boolean" || value === "") continue
    out[name] = typeof value === "number" && value !== 0 && !unitless.has(name) && !name.startsWith("--")
      ? `${value}px`
      : String(value).trim()
  }
  return out as Html.Style
}

function renderCodeSyntax<M>(h: Html.H<M>, line: string, keyPrefix: string): View.Input<M>[] {
  const nodes: View.Input<M>[] = [];
  const tokenPattern =
    /("(?:\\.|[^"\\])*")|(\/\*.*?\*\/|\/\/.*$)|(#[A-Za-z_]\w*)|\b(static|extern|const|volatile|inline|void|for|while|do|if|else|switch|case|break|return|sizeof)\b|\b(s8|u8|s16|u16|s32|u32|s64|u64|f32|f64|bool|HSD_JObj|HSD_GObj|Vec3)\b|\b(0x[0-9A-Fa-f]+|\d+(?:\.\d+)?F?)\b|(\.\.\.)/g;
  let lastIndex = 0;
  for (const match of line.matchAll(tokenPattern)) {
    const index = match.index ?? 0;
    if (index > lastIndex) nodes.push(line.slice(lastIndex, index));
    const [raw, stringToken, commentToken, preprocToken, keywordToken, typeToken, numberToken, ellipsisToken] = match;
    const className = stringToken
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
    nodes.push(
      h.span.class(viewAttr(className)).key(String(`${keyPrefix}-${index}`)).children(viewChild(raw)),
    );
    lastIndex = index + raw.length;
  }
  if (lastIndex < line.length) nodes.push(line.slice(lastIndex));
  return nodes;
}

export const ExampleCodeBlock = <M>(h: Html.H<M>, { label, value }: { label: string; value: string }) => {
  const text = value ?? "";
  const lines = text.length ? text.split(/\r\n|\r|\n/) : [""];
  const digits = String(lines.length).length;
  const variant = /^(fix|good|preferred)$/i.test(label) ? "fix" : "flag";
  return (
    h.div.class(`example-code example-code-${variant}`).children(h.div.class("example-code-header").children(h.span.class("example-code-label").children(viewChild(label)), h.span.class("example-code-count").children(viewChild(num(lines.length)), " lines")), h.div.class("code-block overflow-x-auto").children(h.div.class("font-mono text-[12px] leading-[1.5]").children(viewChild(lines.map((line, index) => {
            const lineNumber = index + 1;
            const isComment = /^\s*(\/\/|\/\*|\*(?:[ /]|$)|;)/.test(line);
            return (
              h.div.class("cb-line").key(String(lineNumber)).style(viewStyle({ gridTemplateColumns: `calc(${digits}ch + 1.5rem) minmax(0,1fr)` })).children(h.span.class("cb-gutter").children(viewChild(lineNumber)), h.span.class(`cb-content${isComment ? " cb-comment" : ""}`).children(viewChild(line ? renderCodeSyntax(h, line, `example-${label}-${lineNumber}`) : "\u00a0")))
            );
          })))))
  );
}
