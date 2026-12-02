/** The bulleted lists of a standard: its summary and an example's description. */
import type { Html } from "@effect/ui/html";

const BulletList = <M>(h: Html.H<M>, kind: "example-description" | "standard-summary", ariaLabel: string, items: ReadonlyArray<string>) => {
  if (items.length === 0) return null;
  return h.ul.attr("aria-label", ariaLabel).class(`${kind}-list`).children(
    items.map((item, index) =>
      h.li.key(`${item.slice(0, 48)}-${index}`).children(
        h.span.attr("aria-hidden", "true").class(`${kind}-bullet`).children("•"),
        h.span.class(`${kind}-text`).children(item),
      )
    ),
  );
};

export const DescriptionBullets = <M>(h: Html.H<M>, { items }: { readonly items: ReadonlyArray<string> }) =>
  BulletList(h, "example-description", "Description", items);

export const StandardSummaryList = <M>(h: Html.H<M>, { items }: { readonly items: ReadonlyArray<string> }) =>
  BulletList(h, "standard-summary", "Summary", items);
