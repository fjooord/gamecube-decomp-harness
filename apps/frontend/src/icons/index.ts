/**
 * The app's icons as view functions: an aria-hidden span sized like the
 * React icons (24px unless `size` says otherwise) that holds the glyph's SVG,
 * stroked in currentColor. Call one with the caller's h: `Check(h, { size: 14 })`.
 */
import type { Html } from "@effect/ui/html";
import { glyphs, type IconName } from "./glyphs";

export interface IconOptions {
  /** Width and height: a number of px or a CSS length. Default 24. */
  readonly size?: number | string | undefined;
  readonly className?: string | undefined;
  readonly color?: string | undefined;
  readonly title?: string | undefined;
}

const DrawIcon = <M>(h: Html.H<M>, name: IconName, options: IconOptions = {}) => {
  const size = options.size ?? 24;
  const dimension = typeof size === "number" ? `${size}px` : size;
  const glyph = glyphs[name];
  return h.span
    .attr("aria-hidden", "true")
    .attr("title", options.title)
    .class("app-icon", options.className)
    .style({
      color: options.color,
      display: "inline-block",
      flexShrink: "0",
      height: dimension,
      lineHeight: "0",
      verticalAlign: "-0.125em",
      width: dimension,
    })
    .children(
      h.svg
        .attr("xmlns", "http://www.w3.org/2000/svg")
        .attr("width", "100%")
        .attr("height", "100%")
        .attr("viewBox", glyph.viewBox)
        .children(
          glyph.parts.map(([tag, attrs], index) =>
            tag === "rect" ? h.rect.key(String(index)).attrs(attrs) : h.path.key(String(index)).attrs(attrs),
          ),
        ),
    );
};

export const Activity = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Activity", options);
export const AlertTriangle = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "AlertTriangle", options);
export const ArrowRight = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "ArrowRight", options);
export const Archive = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Archive", options);
export const Ban = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Ban", options);
export const Bot = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Bot", options);
export const Check = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Check", options);
export const ChevronDown = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "ChevronDown", options);
export const ChevronLeft = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "ChevronLeft", options);
export const ChevronRight = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "ChevronRight", options);
export const ClipboardCheck = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "ClipboardCheck", options);
export const Copy = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Copy", options);
export const Database = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Database", options);
const Download = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Download", options);
export const ExternalLink = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "ExternalLink", options);
const FolderTree = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "FolderTree", options);
const GitBranch = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "GitBranch", options);
const GitPullRequest = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "GitPullRequest", options);
const Hammer = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Hammer", options);
export const Home = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Home", options);
const Link2 = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Link2", options);
export const ListTree = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "ListTree", options);
export const Palette = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Palette", options);
export const Pencil = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Pencil", options);
export const Play = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Play", options);
export const Plus = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Plus", options);
export const RefreshCw = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "RefreshCw", options);
export const RotateCcw = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "RotateCcw", options);
export const Save = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Save", options);
export const Settings = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Settings", options);
export const ShieldCheck = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "ShieldCheck", options);
const Wrench = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "Wrench", options);
export const X = <M>(h: Html.H<M>, options?: IconOptions) => DrawIcon(h, "X", options);
