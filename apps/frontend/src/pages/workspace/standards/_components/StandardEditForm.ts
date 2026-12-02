/** The draft of one standard as a form: its fields, its string lists, the validation errors, and Revert, Validate and Save. */
import type { Html } from "@effect/ui/html";
import { Button, CheckboxField, Field, PanelTitle, SelectField } from "@/components/primitives";
import { Check, Plus, RotateCcw, Save, X } from "@/icons";
import type { StandardRecord } from "@/lib/format";
import {
  STANDARD_DISPOSITION_OPTIONS,
  STANDARD_FAMILY_OPTIONS,
  STANDARD_QA_OPTIONS,
  STANDARD_SEVERITY_OPTIONS,
  STANDARD_STATUS_OPTIONS,
  statusDotClass,
  statusTone,
} from "./shared/standards-model";

type ListKey = "summary" | "do" | "doNot" | "evidenceRefs" | "qaRuleIds" | "preferredRepairs";

const StringListField = <M>(h: Html.H<M>, { items, label, mono = false, onChange, placeholder }: {
  readonly items: ReadonlyArray<string>;
  readonly label: string;
  readonly mono?: boolean;
  readonly onChange: (items: Array<string>) => M;
  readonly placeholder: string;
}) =>
  h.div.class("mb-3").children(
    h.div.class("mb-1.5 flex items-center justify-between gap-2").children(
      h.span.class("text-[10px] uppercase tracking-[0.08em] text-dim").children(label),
      Button(h, { children: "Add", icon: Plus(h, { size: 13 }), onClick: onChange([...items, ""]), title: `Add a ${label} item.`, type: "button" }),
    ),
    items.length === 0
      ? h.p.class("m-0 text-xs text-faint").children("No items yet. Click Add to create one.")
      : h.div.class("grid gap-1.5").children(
        items.map((item, index) =>
          h.div.key(String(index)).class("flex items-center gap-1.5").children(
            h.input
              .class(`min-w-0 flex-1 ${mono ? "font-mono text-[12px]" : "text-[13px]"}`)
              .on("input", ({ value }) => onChange(items.map((current, i) => (i === index ? value : current))))
              .attr("placeholder", placeholder)
              .attr("spellcheck", mono ? "false" : "true")
              .value(item),
            h.button
              .class("inline-flex min-h-7 shrink-0 items-center justify-center border border-line2 bg-raised px-1.5 text-dim hover:border-faint hover:text-fg")
              .on("click", onChange(items.filter((_, i) => i !== index)))
              .attr("title", "Remove this item.")
              .attr("type", "button")
              .children(X(h, { size: 13 })),
          )
        ),
      ),
  );

export const StandardEditForm = <M>(h: Html.H<M>, options: {
  readonly draft: StandardRecord;
  readonly onChange: (draft: StandardRecord) => M;
  readonly onRevert: M;
  readonly onSave: M;
  readonly onValidate: M;
  readonly saveError: string;
  readonly saving: boolean;
  readonly validationErrors: ReadonlyArray<string>;
}) => {
  const { draft, saving } = options;
  const update = (patch: Partial<StandardRecord>) => options.onChange({ ...draft, ...patch });
  // An empty choice clears the field, as the React form set it to undefined.
  const choose = (key: "family" | "disposition" | "severity" | "qaEnforcement", value: string) => {
    if (value) return update({ [key]: value });
    const { [key]: _cleared, ...rest } = draft;
    return options.onChange(rest);
  };
  const list = (key: ListKey, label: string, items: ReadonlyArray<string>, placeholder: string, mono = false) =>
    StringListField(h, { items, label, mono, onChange: (next) => update({ [key]: next }), placeholder });

  return h.div.class("p-5 lg:p-6").children(
    h.div.class("mb-4 flex items-center justify-between gap-2").children(
      PanelTitle(h, { className: "mb-0", children: "Edit Standard" }),
      h.span.class(`flex items-center gap-1.5 text-[11px] uppercase tracking-[0.08em] ${statusTone(draft.status)}`).children(
        h.span.class(`h-2 w-2 rounded-full ${statusDotClass(draft.status)}`),
        draft.status,
      ),
    ),
    Field(h, { label: "Id", onInput: (value) => update({ id: value }), value: draft.id }),
    Field(h, { label: "Title", onInput: (value) => update({ title: value }), value: draft.title }),
    list("summary", "Summary", draft.summary, "One summary bullet for this standard."),
    h.div.class("grid grid-cols-2 gap-3 max-[900px]:grid-cols-1").children(
      SelectField(h, { label: "Status", onChange: (value) => update({ status: value }), options: STANDARD_STATUS_OPTIONS, value: draft.status }),
      SelectField(h, { label: "Family", onChange: (value) => choose("family", value), options: STANDARD_FAMILY_OPTIONS, value: draft.family ?? "" }),
      SelectField(h, { label: "Disposition", onChange: (value) => choose("disposition", value), options: STANDARD_DISPOSITION_OPTIONS, value: draft.disposition ?? "" }),
      SelectField(h, { label: "Severity", onChange: (value) => choose("severity", value), options: STANDARD_SEVERITY_OPTIONS, value: draft.severity ?? "" }),
      SelectField(h, { label: "QA Enforcement", onChange: (value) => choose("qaEnforcement", value), options: STANDARD_QA_OPTIONS, value: draft.qaEnforcement ?? "" }),
      Field(h, { label: "Retired Into", onInput: (value) => update({ retiredInto: value }), value: draft.retiredInto ?? "" }),
    ),
    CheckboxField(h, { checked: draft.workerFacing !== false, label: "Worker-facing standard", onChange: (checked) => update({ workerFacing: checked }) }),
    Field(h, { label: "Example Policy", onInput: (value) => update({ examplePolicy: value }), value: draft.examplePolicy ?? "" }),
    list("qaRuleIds", "QA rule ids", draft.qaRuleIds ?? [], "e.g. pointer_offset_arithmetic", true),
    list("preferredRepairs", "Preferred repairs", draft.preferredRepairs ?? [], "Concrete repair route this standard prefers."),
    h.div.class("grid gap-4").children(
      list("do", "Preferred signals", draft.do, "Positive source shape or review signal."),
      list("doNot", "Rejected signals", draft.doNot, "Rejected shortcut or source shape."),
    ),
    list("evidenceRefs", "Evidence refs", draft.evidenceRefs, "e.g. review_corpus:literal-cleanup", true),
    options.validationErrors.length > 0
      ? h.ul.class("m-0 grid gap-1 p-0 text-xs text-down").children(options.validationErrors.map((error) => h.li.key(error).class("list-none").children(error)))
      : null,
    options.saveError ? h.p.class("m-0 text-xs text-down").children(options.saveError) : null,
    h.div.class("flex flex-wrap gap-2").children(
      Button(h, { children: "Revert", disabled: saving, icon: RotateCcw(h, { size: 13 }), onClick: options.onRevert, title: "Discard edits and reload the saved record.", type: "button" }),
      Button(h, { children: "Validate", disabled: saving, icon: Check(h, { size: 13 }), onClick: options.onValidate, title: "Run field validation without saving.", type: "button" }),
      Button(h, { children: saving ? "Saving…" : "Save", disabled: saving, icon: Save(h, { size: 13 }), onClick: options.onSave, tone: "primary", type: "button" }),
    ),
  );
};
