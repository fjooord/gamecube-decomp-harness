/** One standard read-only: its summary, metadata chips and code examples, with Edit. */
import type { Html } from "@effect/ui/html";
import { Button } from "@/components/primitives";
import { Pencil } from "@/icons";
import type { StandardExampleRecord, StandardRecord } from "@/lib/format";
import { ExampleCodeBlock } from "./shared/ExampleCodeBlock";
import { DescriptionBullets, StandardSummaryList } from "./shared/lists";
import { MetadataChip } from "./shared/MetadataChip";
import { familyLabel, prettySlug, shortStandardId, statusTone } from "./shared/standards-model";

const SECTION_LABEL = "text-[10px] font-bold uppercase tracking-[0.12em] text-dim";

export const StandardDetail = <M>(h: Html.H<M>, { examples, onEdit, record }: {
  readonly examples: ReadonlyArray<StandardExampleRecord>;
  readonly onEdit: M;
  readonly record: StandardRecord;
}) => {
  const rows: Array<{ label: string; value?: string | undefined; tone?: string; title?: string | undefined }> = [
    { label: "Status", value: record.status, tone: statusTone(record.status) },
    { label: "Scope", value: record.scope, title: record.scope === "global" ? "Composed from the global standards root" : undefined },
    { label: "Family", value: record.family ? familyLabel(record.family) : undefined, title: record.family ?? undefined },
    { label: "Disposition", value: record.disposition },
    { label: "Severity", value: record.severity },
    { label: "QA", value: record.qaEnforcement },
    { label: "Worker", value: record.workerFacing === false ? "not injected" : "injected" },
    { label: "Retired Into", value: record.retiredInto ?? undefined },
    { label: "Examples", value: String(examples.length) },
  ];
  const shown = rows.filter((row) => row.value);
  const title = record.title || shortStandardId(record.id);

  return h.div.class("p-5 lg:p-6").children(
    h.div.class("flex items-start justify-between gap-3").children(
      h.h3.class("m-0 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[18px] font-bold leading-snug text-fg").attr("title", title).children(title),
      Button(h, { children: "Edit", className: "shrink-0", icon: Pencil(h, { size: 13 }), onClick: onEdit, type: "button" }),
    ),
    h.div.class("mt-5 grid gap-5").children(
      h.section.class("grid gap-2").children(
        h.div.class(SECTION_LABEL).children("Description"),
        StandardSummaryList(h, { items: record.summary }),
      ),
      h.section.class("grid gap-3").children(
        h.div.class("flex flex-wrap items-center justify-between gap-2").children(
          h.div.class(SECTION_LABEL).children("Code Examples"),
          h.div.class("flex flex-wrap gap-1.5").children(shown.map((row) => MetadataChip(h, { label: row.label, value: row.value })?.key(row.label))),
        ),
        examples.length === 0
          ? h.div.class("border border-line bg-card px-3 py-4 text-[13px] text-faint").children("No code examples recorded for this standard.")
          : examples.map((example, index) => {
            const isCanonical = example.id === record.canonicalExample?.id || index === 0;
            return h.article.key(example.id).class("overflow-hidden border border-line bg-card").children(
              h.div.class("flex flex-wrap items-center justify-between gap-2 border-b border-line bg-raised px-3 py-2").children(
                h.div.class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[13px] font-bold text-fg").attr("title", example.id).children(prettySlug(example.id)),
                h.div.class("flex flex-wrap gap-1.5").children(
                  isCanonical ? MetadataChip(h, { label: "context", value: "canonical" }) : null,
                  MetadataChip(h, { value: example.severity }),
                  example.qaRuleId ? MetadataChip(h, { label: "rule", value: example.qaRuleId }) : null,
                ),
              ),
              h.div.class("grid gap-3 p-3 xl:grid-cols-2").children(
                ExampleCodeBlock(h, { label: "Bad", value: example.badPattern }),
                ExampleCodeBlock(h, { label: "Good", value: example.preferredShape }),
              ),
              h.div.class("border-t border-line px-3 py-3").children(
                h.div.class("mb-1.5 text-[10px] font-bold uppercase tracking-[0.1em] text-dim").children("Why"),
                DescriptionBullets(h, { items: example.description }),
              ),
            );
          }),
      ),
      record.qaRuleIds?.length
        ? h.section.class("grid gap-2").children(
          h.div.class(SECTION_LABEL).children("Metadata"),
          h.div.class("flex flex-wrap gap-1.5").children(
            record.qaRuleIds.map((ruleId) => MetadataChip(h, { label: "rule", value: ruleId })?.key(ruleId)),
          ),
        )
        : null,
    ),
  );
};
