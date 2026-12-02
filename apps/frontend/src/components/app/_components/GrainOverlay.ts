/** The grain and SVG normal-map layers over the app, drawn from the style settings. */
import type { Html } from "@effect/ui/html";
import type { GrainSettings } from "@/lib/styleSettings";

// focusable is not in the typed SVG attribute list: a plain record passes it.
const SVG_ATTRS: Record<string, string> = { focusable: "false", preserveAspectRatio: "none" };

export const GrainOverlay = <M>(h: Html.H<M>, { settings }: { readonly settings: GrainSettings }) => {
  const contrastIntercept = String((1 - settings.contrast) / 2);
  const slope = String(settings.contrast);
  const func = (tag: string) => h.el(tag).attrs({ type: "linear", slope, intercept: contrastIntercept });
  return h.div.class("contents").children(
    h.div
      .key("normal")
      .attr("aria-hidden", "true")
      .class("app-normal-layer")
      .style({ "--normal-opacity": String(settings.svgNormal.enabled ? settings.svgNormal.opacity : 0) })
      .children(
        h.svg.class("h-full w-full").attrs(SVG_ATTRS).children(
          h.filter.attr("id", "app-normal-map-filter").attrs({ "color-interpolation-filters": "sRGB" }).children(
            h.el("feTurbulence").attrs({
              baseFrequency: String(settings.svgNormal.frequency), numOctaves: "2", seed: "17", stitchTiles: "stitch", type: "fractalNoise", result: "normal-noise",
            }),
            h.el("feDiffuseLighting").attrs({
              diffuseConstant: "1.18", in: "normal-noise", "lighting-color": "#ffffff", result: "normal-light", surfaceScale: String(settings.svgNormal.depth),
            }).children(
              h.el("feDistantLight").attrs({ azimuth: String(settings.svgNormal.azimuth), elevation: String(settings.svgNormal.elevation) }),
            ),
            h.el("feFlood").attrs({ "flood-color": "#808080", result: "normal-base" }),
            h.el("feBlend").attrs({ in: "normal-base", in2: "normal-light", mode: "overlay" }),
          ),
          h.rect.attrs({ filter: "url(#app-normal-map-filter)", height: "100%", width: "100%" }),
        ),
      ),
    h.div
      .key("grain")
      .attr("aria-hidden", "true")
      .class("app-grain-layer")
      .style({
        "--grain-opacity": String(settings.enabled ? settings.opacity * settings.softening.background : 0),
        "--grain-blend-mode": settings.blendMode,
      })
      .children(
        h.svg.class("h-full w-full").attrs(SVG_ATTRS).children(
          h.filter.attr("id", "app-grain-filter").attrs({ "color-interpolation-filters": "sRGB" }).children(
            h.el("feTurbulence").attrs({ baseFrequency: String(settings.frequency), numOctaves: "2", seed: "7", stitchTiles: "stitch", type: "fractalNoise" }),
            h.el("feColorMatrix").attrs({ type: "saturate", values: "0" }),
            h.el("feComponentTransfer").children(func("feFuncR"), func("feFuncG"), func("feFuncB")),
          ),
          h.rect.attrs({ filter: "url(#app-grain-filter)", height: "100%", width: "100%" }),
        ),
      ),
  );
};
