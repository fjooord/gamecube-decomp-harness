/** The Style section: the global grain, softening, SVG normal and CSS bevel controls, and a readout. */
import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { Button, CheckboxField, InfoRows, PageHeader, PanelSection, PanelTitle } from "@/components/primitives";
import { RotateCcw } from "@/icons";
import { DEFAULT_GRAIN_SETTINGS, GRAIN_BLEND_OPTIONS, GrainBlendMode, SOFTENING_CHANNEL_OPTIONS, type GrainSettingsPatch } from "@/lib/styleSettings";
import { GrainSettingsPatchValue } from "@/domain/values";
import { WorkspacePageEvents, WorkspacePageProps } from "@/pages/workspace/_lib/page";

const percentLabel = (value: number): string => `${Math.round(value * 100)}%`;
const degreeLabel = (value: number): string => `${Math.round(value)}deg`;
const pxLabel = (value: number): string => `${value.toFixed(1)}px`;

const StylePageMessage = UiSchema.TaggedEnum({
  /** One control changed: the patch it makes to the settings. */
  ChangedSetting: { patch: GrainSettingsPatchValue },
  ClickedReset: {},
  ChangedBlend: { value: Schema.String },
});

const StylePageDef = Html.component({
  name: "StylePage",
  props: WorkspacePageProps,
  model: Schema.Null,
  message: StylePageMessage,
  events: WorkspacePageEvents,
});

const isBlendMode = Schema.is(GrainBlendMode);

/** A labelled range with its value label (the React StyleSlider). */
const StyleSlider = <M>(h: Html.H<M>, options: {
  readonly label: string;
  readonly max: number;
  readonly min: number;
  readonly step: number;
  readonly value: number;
  readonly valueLabel: string;
  readonly onChange: (value: number) => M;
}) =>
  h.label.class("block text-[10px] uppercase tracking-[0.08em] text-dim").children(
    h.span.class("flex items-center justify-between gap-3").children(
      h.span.children(options.label),
      h.span.class("text-[11px] normal-case tracking-normal text-soft").children(options.valueLabel),
    ),
    h.input
      .class("style-range mt-2")
      .attr("max", String(options.max))
      .attr("min", String(options.min))
      .attr("step", String(options.step))
      .attr("type", "range")
      .value(String(options.value))
      .on("input", ({ value }) => options.onChange(Number(value))),
  );

const change = (patch: GrainSettingsPatch) => StylePageMessage.ChangedSetting({ patch });

export const StylePage = StylePageDef.make({
  init: () => null,
  update: {
    ChangedSetting: ($, { patch }) => $.emit(WorkspacePageEvents.RequestedGrainSettings({ patch })),
    ClickedReset: ($) => $.emit(WorkspacePageEvents.RequestedGrainSettings({ patch: DEFAULT_GRAIN_SETTINGS })),
    ChangedBlend: ($, { value }) =>
      isBlendMode(value) ? $.emit(WorkspacePageEvents.RequestedGrainSettings({ patch: { blendMode: value } })) : null,
  },
  view: (h) => {
    const settings = h.props.grainSettings;
    return h.div.class("contents").children(
      PageHeader(h, { kicker: h.props.view.game?.displayName ?? "No game selected", title: "Style" }),
      h.div.class("@container grid min-h-0 flex-1 content-start gap-4 overflow-auto p-4").children(
        h.div.class("grid grid-cols-1 gap-4 @[760px]:grid-cols-[minmax(320px,0.75fr)_minmax(0,1fr)]").children(
          h.div.class("grid content-start gap-4").children(
            PanelSection(h, {
              children: [
                h.div.class("mb-3 flex flex-wrap items-center justify-between gap-2").children(
                  PanelTitle(h, { className: "mb-0", children: "Global Grain" }),
                  Button(h, { icon: RotateCcw(h, { size: 13 }), onClick: StylePageMessage.ClickedReset(), type: "button", children: "Reset" }),
                ),
                CheckboxField(h, { checked: settings.enabled, label: "Enable grain", onChange: (enabled) => change({ enabled }) }),
                h.div.class("mt-4 grid gap-4").children(
                  StyleSlider(h, { label: "Intensity", max: 0.24, min: 0, onChange: (opacity) => change({ opacity }), step: 0.01, value: settings.opacity, valueLabel: percentLabel(settings.opacity) }),
                  StyleSlider(h, { label: "Density", max: 1.6, min: 0.25, onChange: (frequency) => change({ frequency }), step: 0.05, value: settings.frequency, valueLabel: settings.frequency.toFixed(2) }),
                  StyleSlider(h, { label: "Contrast", max: 2.2, min: 0.55, onChange: (contrast) => change({ contrast }), step: 0.05, value: settings.contrast, valueLabel: `${settings.contrast.toFixed(2)}x` }),
                  h.label.class("block text-[10px] uppercase tracking-[0.08em] text-dim").children(
                    h.span.children("Blend"),
                    h.select
                      .class("mt-1.5 text-[13px] normal-case tracking-normal")
                      .value(settings.blendMode)
                      .on("change", ({ value }) => StylePageMessage.ChangedBlend({ value }))
                      .children(GRAIN_BLEND_OPTIONS.map((option) => h.option.key(option.id).attr("value", option.id).children(option.label))),
                  ),
                ),
              ],
            }),
            PanelSection(h, {
              children: [
                PanelTitle(h, { children: "Softening Mix" }),
                h.div.class("grid gap-4").children(
                  SOFTENING_CHANNEL_OPTIONS.map((option) =>
                    h.div.key(option.id).class("contents").children(
                      StyleSlider(h, {
                        label: option.label,
                        max: 1,
                        min: 0,
                        onChange: (value) => change({ softening: { [option.id]: value } }),
                        step: 0.01,
                        value: settings.softening[option.id],
                        valueLabel: percentLabel(settings.softening[option.id]),
                      }),
                    ),
                  ),
                ),
              ],
            }),
            PanelSection(h, {
              children: [
                PanelTitle(h, { children: "SVG Normal" }),
                CheckboxField(h, { checked: settings.svgNormal.enabled, label: "Enable SVG normal", onChange: (enabled) => change({ svgNormal: { enabled } }) }),
                h.div.class("mt-4 grid gap-4").children(
                  StyleSlider(h, { label: "Opacity", max: 0.2, min: 0, onChange: (opacity) => change({ svgNormal: { opacity } }), step: 0.01, value: settings.svgNormal.opacity, valueLabel: percentLabel(settings.svgNormal.opacity) }),
                  StyleSlider(h, { label: "Texture", max: 1.8, min: 0.12, onChange: (frequency) => change({ svgNormal: { frequency } }), step: 0.02, value: settings.svgNormal.frequency, valueLabel: settings.svgNormal.frequency.toFixed(2) }),
                  StyleSlider(h, { label: "Depth", max: 8, min: 0, onChange: (depth) => change({ svgNormal: { depth } }), step: 0.1, value: settings.svgNormal.depth, valueLabel: settings.svgNormal.depth.toFixed(1) }),
                  StyleSlider(h, { label: "Light Angle", max: 360, min: 0, onChange: (azimuth) => change({ svgNormal: { azimuth } }), step: 1, value: settings.svgNormal.azimuth, valueLabel: degreeLabel(settings.svgNormal.azimuth) }),
                  StyleSlider(h, { label: "Light Height", max: 90, min: 5, onChange: (elevation) => change({ svgNormal: { elevation } }), step: 1, value: settings.svgNormal.elevation, valueLabel: degreeLabel(settings.svgNormal.elevation) }),
                ),
              ],
            }),
            PanelSection(h, {
              children: [
                PanelTitle(h, { children: "CSS Bevel" }),
                CheckboxField(h, { checked: settings.cssBevel.enabled, label: "Enable CSS bevel", onChange: (enabled) => change({ cssBevel: { enabled } }) }),
                h.div.class("mt-4 grid gap-4").children(
                  StyleSlider(h, { label: "Strength", max: 1, min: 0, onChange: (strength) => change({ cssBevel: { strength } }), step: 0.01, value: settings.cssBevel.strength, valueLabel: percentLabel(settings.cssBevel.strength) }),
                  StyleSlider(h, { label: "Depth", max: 4, min: 0, onChange: (depth) => change({ cssBevel: { depth } }), step: 0.1, value: settings.cssBevel.depth, valueLabel: pxLabel(settings.cssBevel.depth) }),
                  StyleSlider(h, { label: "Highlight", max: 1, min: 0, onChange: (highlight) => change({ cssBevel: { highlight } }), step: 0.01, value: settings.cssBevel.highlight, valueLabel: percentLabel(settings.cssBevel.highlight) }),
                  StyleSlider(h, { label: "Shadow", max: 1, min: 0, onChange: (shadow) => change({ cssBevel: { shadow } }), step: 0.01, value: settings.cssBevel.shadow, valueLabel: percentLabel(settings.cssBevel.shadow) }),
                  StyleSlider(h, { label: "Text", max: 1, min: 0, onChange: (text) => change({ cssBevel: { text } }), step: 0.01, value: settings.cssBevel.text, valueLabel: percentLabel(settings.cssBevel.text) }),
                ),
              ],
            }),
          ),
          PanelSection(h, {
            children: [
              PanelTitle(h, { children: "Readout" }),
              InfoRows(h, {
                rows: [
                  ["State", settings.enabled ? "enabled" : "off", settings.enabled ? "text-up" : "text-dim"],
                  ["Intensity", percentLabel(settings.opacity)],
                  ["Density", settings.frequency.toFixed(2)],
                  ["Contrast", `${settings.contrast.toFixed(2)}x`],
                  ["Blend", GRAIN_BLEND_OPTIONS.find((option) => option.id === settings.blendMode)?.label ?? settings.blendMode],
                  ["Background", percentLabel(settings.softening.background)],
                  ["Font", percentLabel(settings.softening.font)],
                  ["Borders", percentLabel(settings.softening.borders)],
                  ["Icons", percentLabel(settings.softening.icons)],
                  ["SVG Normal", settings.svgNormal.enabled ? "enabled" : "off", settings.svgNormal.enabled ? "text-up" : "text-dim"],
                  ["SVG Texture", settings.svgNormal.frequency.toFixed(2)],
                  ["SVG Depth", settings.svgNormal.depth.toFixed(1)],
                  ["SVG Light", `${degreeLabel(settings.svgNormal.azimuth)} / ${degreeLabel(settings.svgNormal.elevation)}`],
                  ["CSS Bevel", settings.cssBevel.enabled ? "enabled" : "off", settings.cssBevel.enabled ? "text-up" : "text-dim"],
                  ["Bevel Strength", percentLabel(settings.cssBevel.strength)],
                  ["Bevel Depth", pxLabel(settings.cssBevel.depth)],
                ],
              }),
            ],
          }),
        ),
      ),
    );
  },
});
