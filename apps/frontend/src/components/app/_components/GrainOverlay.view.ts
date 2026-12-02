// generated from src/components/app/_components/GrainOverlay.tsx@7c8e5f150d44cc85da57ad644de26d0c805ef77b15f949950cd66210db9f0e1d
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { GrainSettings } from "@/lib/styleSettings"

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

export const GrainOverlay = <M>(h: Html.H<M>, { settings }: { settings: GrainSettings }) => {
  const contrastIntercept = (1 - settings.contrast) / 2;
  const grainStyle = {
    "--grain-opacity": settings.enabled ? settings.opacity * settings.softening.background : 0,
    "--grain-blend-mode": settings.blendMode,
  } as Readonly<Record<string, string | number | null | undefined>>;
  const normalStyle = {
    "--normal-opacity": settings.svgNormal.enabled ? settings.svgNormal.opacity : 0,
  } as Readonly<Record<string, string | number | null | undefined>>;
  return (
    [h.div.attr("aria-hidden", "true").class("app-normal-layer").style(viewStyle(normalStyle)).children(h.svg.class("h-full w-full").attr("focusable", "false").attr("preserveAspectRatio", "none").children(h.filter.attr("id", "app-normal-map-filter").attr("color-interpolation-filters", "sRGB").children(h.el("feTurbulence").attr("basefrequency", viewAttr(String(settings.svgNormal.frequency))).attr("numoctaves", "2").attr("seed", "17").attr("stitchtiles", "stitch").attr("type", "fractalNoise").attr("result", "normal-noise"), h.el("feDiffuseLighting").attr("diffuseconstant", "1.18").attr("in", "normal-noise").attr("lightingcolor", "#ffffff").attr("result", "normal-light").attr("surfacescale", viewAttr(String(settings.svgNormal.depth))).children(h.el("feDistantLight").attr("azimuth", viewAttr(String(settings.svgNormal.azimuth))).attr("elevation", viewAttr(String(settings.svgNormal.elevation)))), h.el("feFlood").attr("flood-color", "#808080").attr("result", "normal-base"), h.el("feBlend").attr("in", "normal-base").attr("in2", "normal-light").attr("mode", "overlay")), h.rect.attr("filter", "url(#app-normal-map-filter)").attr("height", "100%").attr("width", "100%"))), h.div.attr("aria-hidden", "true").class("app-grain-layer").style(viewStyle(grainStyle)).children(h.svg.class("h-full w-full").attr("focusable", "false").attr("preserveAspectRatio", "none").children(h.filter.attr("id", "app-grain-filter").attr("color-interpolation-filters", "sRGB").children(h.el("feTurbulence").attr("basefrequency", viewAttr(String(settings.frequency))).attr("numoctaves", "2").attr("seed", "7").attr("stitchtiles", "stitch").attr("type", "fractalNoise"), h.el("feColorMatrix").attr("type", "saturate").attr("values", "0"), h.el("feComponentTransfer").children(h.el("feFuncR").attr("type", "linear").attr("slope", viewAttr(String(settings.contrast))).attr("intercept", viewAttr(String(contrastIntercept))), h.el("feFuncG").attr("type", "linear").attr("slope", viewAttr(String(settings.contrast))).attr("intercept", viewAttr(String(contrastIntercept))), h.el("feFuncB").attr("type", "linear").attr("slope", viewAttr(String(settings.contrast))).attr("intercept", viewAttr(String(contrastIntercept))))), h.rect.attr("filter", "url(#app-grain-filter)").attr("height", "100%").attr("width", "100%")))]
  );
}
