/** The game workspace navigation: the open rail with labelled items, or the collapsed icon rail. */
import type { Html } from "@effect/ui/html";
import { NavItem } from "@/components/primitives";
import { Activity, Bot, ChevronLeft, ChevronRight, ClipboardCheck, Database, Home, ListTree, Palette, Settings, ShieldCheck } from "@/icons";
import { WORKSPACE_SECTIONS, type WorkspaceSection } from "@/routing";
import type { WorkspaceRoute } from "@/pages/workspace/_lib/page";

const SectionIcon = <M>(h: Html.H<M>, id: WorkspaceSection) => {
  const options = { size: 18 };
  switch (id) {
    case "overview": return Home(h, options);
    case "standards": return ClipboardCheck(h, options);
    case "harness": return ListTree(h, options);
    case "agents": return Bot(h, options);
    case "trace": return Activity(h, options);
    case "knowledge": return Database(h, options);
    case "settings": return Settings(h, options);
    case "style": return Palette(h, options);
    case "reviews": return ShieldCheck(h, options);
  }
};

const sections = (ids: ReadonlyArray<WorkspaceSection>) =>
  ids.flatMap((id) => WORKSPACE_SECTIONS.filter((section) => section.id === id));

const GROUPS = [sections(["overview", "harness", "reviews"]), sections(["standards", "knowledge"]), sections(["agents", "trace"]), sections(["settings"])];
const JOURNAL_GROUPS = [sections(["overview", "harness", "reviews"]), sections(["knowledge"]), sections(["agents", "trace"])];
const JOURNAL_DESCRIPTIONS: Partial<Record<WorkspaceSection, string>> = {
  overview: "Game match and build measurements.",
  harness: "Workers, results, and build history.",
  reviews: "Natural code, nudges, and uncertain checks.",
  knowledge: "Saved lessons, facts, links, and follow-ups.",
  agents: "Worker prompts and execution.",
  trace: "Worker traces and function scores.",
};
const STYLE_SECTION = sections(["style"])[0]!;

export interface WorkspaceSidebarOptions<M> {
  readonly journal?: boolean;
  readonly collapsed: boolean;
  readonly route: WorkspaceRoute;
  readonly onCollapsedChange: (collapsed: boolean) => M;
  readonly onSection: (section: WorkspaceSection) => M;
  readonly onDashboard: M;
}

const IconButton = <M>(h: Html.H<M>, options: WorkspaceSidebarOptions<M>, item: (typeof WORKSPACE_SECTIONS)[number]) =>
  h.button
    .attr("aria-current", options.route.section === item.id ? "page" : undefined)
    .class(`inline-flex h-8 w-8 shrink-0 items-center justify-center border ${
      options.route.section === item.id ? "border-up/60 bg-up/[0.03] text-up" : "border-line bg-card text-soft hover:border-line2 hover:bg-raised"
    }`)
    .on("click", options.onSection(item.id))
    .attr("title", item.label)
    .attr("type", "button")
    .children(SectionIcon(h, item.id), h.span.class("sr-only").children(item.label));

export const WorkspaceSidebar = <M>(h: Html.H<M>, options: WorkspaceSidebarOptions<M>) => {
  const groups = options.journal ? JOURNAL_GROUPS : GROUPS;
  if (options.collapsed) {
    const separator = (key: string) =>
      h.div.key(key).class("my-1 h-px w-5 shrink-0 bg-line2 max-[780px]:mx-1 max-[780px]:my-0 max-[780px]:h-5 max-[780px]:w-px").attr("role", "separator");
    return h.aside.class("sidebar-rail sidebar-rail-collapsed grid min-w-0 overflow-hidden border-r border-line2 bg-ink max-[780px]:block").children(
      h.div.class("sidebar-rail-tab z-10 flex h-full flex-col items-center justify-start gap-3 bg-raised px-0 max-[780px]:h-[42px] max-[780px]:flex-row max-[780px]:items-center max-[780px]:gap-2 max-[780px]:px-3").children(
        h.div.class("flex h-[68px] w-full shrink-0 items-center justify-center border-b border-line2 max-[780px]:h-auto max-[780px]:w-auto").children(
          h.button
            .attr("aria-expanded", "false")
            .class("inline-flex h-8 w-8 shrink-0 items-center justify-center border border-line2 bg-raised text-soft hover:border-faint hover:text-fg")
            .on("click", options.onCollapsedChange(false))
            .attr("title", "Show game navigation")
            .attr("type", "button")
            .children(ChevronRight(h, { size: 16 }), h.span.class("sr-only").children("Show")),
        ),
        h.nav
          .class("flex min-h-0 w-full flex-1 flex-col items-center gap-2 overflow-auto max-[780px]:w-auto max-[780px]:flex-none max-[780px]:flex-row max-[780px]:overflow-visible")
          .attr("aria-label", "Game workspace")
          .children(
            groups.flatMap((group, index) => [
              ...(index === 0 ? [] : [separator(`separator-${index}`)]),
              ...group.map((item) => h.div.key(item.id).class("contents").children(IconButton(h, options, item))),
            ]),
          ),
        h.div.class("mt-auto flex w-full shrink-0 flex-col items-center gap-2 border-t border-line2 py-2 max-[780px]:ml-auto max-[780px]:mt-0 max-[780px]:w-auto max-[780px]:border-l max-[780px]:border-t-0 max-[780px]:px-2 max-[780px]:py-0").children(
          IconButton(h, options, STYLE_SECTION),
        ),
      ),
    );
  }

  const navItem = (item: (typeof WORKSPACE_SECTIONS)[number]) =>
    h.div.key(item.id).class("contents").children(
      NavItem(h, {
        active: options.route.section === item.id,
        description: options.journal ? JOURNAL_DESCRIPTIONS[item.id] ?? item.description : item.description,
        icon: SectionIcon(h, item.id),
        label: item.label,
        onClick: () => options.onSection(item.id),
      }),
    );
  return h.aside.class("sidebar-rail sidebar-rail-open min-w-0 overflow-hidden border-r border-line2 bg-ink").children(
    h.div.class("sidebar-rail-content flex h-full min-h-0 flex-col").children(
      h.div.class("z-10 flex h-[68px] shrink-0 items-center gap-2 border-b border-line2 bg-raised px-3 py-3").children(
        h.button
          .attr("aria-expanded", "true")
          .class("inline-flex h-8 w-8 shrink-0 items-center justify-center border border-line2 bg-raised text-soft hover:border-faint hover:text-fg")
          .on("click", options.onCollapsedChange(true))
          .attr("title", "Collapse navigation")
          .attr("type", "button")
          .children(ChevronLeft(h, { size: 16 }), h.span.class("sr-only").children("Collapse")),
        h.h1.class("m-0 min-w-0 flex-1 overflow-hidden whitespace-nowrap px-3 text-center text-[13px] font-bold uppercase tracking-[0.14em] text-fg").children("GC DECOMP HARNESS"),
      ),
      h.div.class("min-h-0 flex-1 overflow-auto").children(
        h.div.class("grid gap-2.5 p-2.5").children(
          h.nav.class("grid gap-1.5").attr("aria-label", "Game workspace").children(
            groups.flatMap((group, index) => [
              ...(index === 0 ? [] : [h.div.key(`separator-${index}`).class("my-1 border-t border-line2").attr("role", "separator")]),
              ...group.map(navItem),
            ]),
          ),
        ),
      ),
      h.div.class("grid shrink-0 gap-1.5 border-t border-line2 p-2.5").children(
        options.journal ? null : h.button
          .class("flex min-h-7 items-center justify-center gap-1 text-[10px] font-bold uppercase tracking-[0.16em] text-dim hover:text-soft")
          .on("click", options.onDashboard)
          .attr("title", "Back to all games")
          .attr("type", "button")
          .children(ChevronLeft(h, { size: 12 }), " All Games"),
        NavItem(h, {
          active: options.route.section === STYLE_SECTION.id,
          description: STYLE_SECTION.description,
          icon: SectionIcon(h, STYLE_SECTION.id),
          label: STYLE_SECTION.label,
          onClick: () => options.onSection(STYLE_SECTION.id),
        }),
      ),
    ),
  );
};
