import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { activeWorker, auditJobs, awayFromTools, codeRightLabel, partialLabels, confirmedChanges, displayClass, finished, finishedLabel, formatScore as score,
  judgeLabel, nearer, originLabel, publishedRepairs, repairLabel, withdrawalReason, type Item, type Snapshot } from "../../../../journalSummary";
import { num } from "@/lib/format";
import { improvedPageSize } from "./_lib/constants";
import { heading, Pager, panel, PlaceholderRows, TabButton, tableHead } from "./WorkTables";

const elapsed = (ms: number) => Math.floor(ms / 60000) + "m " + Math.floor(ms / 1000 % 60) + "s";

export function EngineWorkTables<M>(h: Html.H<M>, { s, href, text, filter, onFilter }: {
  s: Snapshot;
  href: (id: string) => string;
  text: string;
  filter: string;
  onFilter: (key: string) => M;
}) {
  const query = text.trim().toLowerCase();
  const found = (...fields: string[]) => !query || fields.join(" ").toLowerCase().includes(query);
  const repairs = publishedRepairs(s);
  const corrections = auditJobs(s);
  const labels = partialLabels(s);
  const result = (r: Item) => r.status === "withdrawn" ? r.status : corrections.has(r.id) ? "correction" : labels.has(r.id) ? (labels.get(r.id) === codeRightLabel ? "code right" : "code gain") : repairs.has(r.id) ? "repair"
    : r.status === "failed" || r.status === "interrupted" ? r.status : r.integration?.reason ? "refused"
    : r.verdict || (r.final === null ? r.status : r.final === 100 ? "No gate" : "better");
  const rows = s.rows.filter(r => found(r.symbol, r.unit, r.source, r.id, r.reason, r.verdict, r.step, r.status, r.judgeClass ?? "",
    judgeLabel(displayClass(r)), r.note ?? "", originLabel(r), r.integration?.reason ?? "", corrections.has(r.id) ? "audit correction" : repairs.has(r.id) ? "shared repair" : labels.get(r.id) ?? ""));
  const active = rows.filter(activeWorker).sort((a, b) => a.place - b.place);
  const done = rows.filter(r => r.ended !== null && r.ended >= s.since).sort((a, b) => b.ended! - a.ended!);
  const quiet = (r: Item) => s.now - r.last >= 180000 || awayFromTools(s, r);
  const { matches, count, gains, gainCount, breakages } = confirmedChanges(s, found);

  // Keep the page and selected tab independent for each table.
  const state = new URLSearchParams(filter);
  const verdict = state.get("verdict") ?? "";
  const table = <T,>(name: string, title: string, total: number, groups: Record<string, T[]>, headers: string[],
    render: (row: T, index: number) => View.Content<M>, empty: string, counts: Record<string, number> = {}) => {
    const tab = state.get(name) ?? "";
    const selected = Object.hasOwn(groups, tab) ? tab
      : name === "confirmed" && query && !matches.length && gains.length ? "Gains" : Object.keys(groups)[0]!;
    const items = groups[selected]!;
    const running = name === "active";
    const size = running ? Math.max(items.length, 1) : improvedPageSize;
    const pages = Math.max(1, Math.ceil(items.length / size));
    const page = Math.max(0, Math.min(Number(state.get(name + "Page")) || 0, pages - 1));
    const visible = items.slice(page * size, (page + 1) * size);
    const change = (group: string, next = 0, value = "") => {
      const params = new URLSearchParams(state);
      if (name === "results") {
        if (value) params.set("verdict", value);
        else params.delete("verdict");
      }
      params.set(name, group);
      params.set(name + "Page", String(next));
      return onFilter(params.toString());
    };
    return h.section.key(name).class(name === "active" ? "h-full min-w-0 p-3 @max-[940px]:order-first" : panel + " min-w-0").children(
      h.div.class(tableHead).children(
        h.h2.class(heading).children(title + " (" + num(total) + ")"),
        running ? null : Pager(h, { className: "flex min-h-7 items-center gap-2", page, pages, nextDisabled: page >= pages - 1,
          previous: change(selected, page - 1, verdict), next: change(selected, page + 1, verdict) }),
      ),
      h.div.class("overflow-hidden border border-line bg-inset").children(
        h.div.class("grid min-h-9 border-b border-line bg-inset " + (running ? "grid-cols-4" : "grid-cols-3")).attrs({ role: "tablist", "aria-label": title }).children(
          Object.entries(groups).map(([key, values]) => TabButton(h, {
            label: (name === "results" && key === "All" && (judgeLabel(verdict) || verdict) || key) + " (" + num(counts[key] ?? values.length) + ")", active: selected === key, onClick: change(key),
            className: "min-w-0 border-0 border-r border-line last:border-r-0 wrap-anywhere" +
              (key === "Breakages" || key === "Failed" ? " text-down" : ""),
          }).key(key)),
        ),
        h.div.key(selected).class(running ? "max-h-[60dvh] overflow-auto [&_th]:sticky [&_th]:top-0" : "overflow-auto").children(
          h.table.class((name === "active" ? "active-table " : "") + "@max-[940px]:[&_.placeholder-row]:hidden").children(
            h.thead.children(h.tr.children(headers.map((label, i) =>
              h.th.key(label).class(i === 0 ? "text-left" : label === "Result" ? "w-24 text-right" : "w-20 text-right").children(
                label === "Result" ? h.select.class("min-h-0 max-w-full border-0 bg-transparent p-0 text-inherit")
                  .attr("aria-label", "Filter worker verdict").value(verdict)
                  .on("change", ({ value }) => change("All", 0, value)).children(
                    ["", "held", "natural", "nudge", "unsure", "withdrawn", "supported", "plausible", "trick", "repair", "correction", "code right", "refused", "interrupted", "No gate"].map(v =>
                      h.option.key(v || "all").attr("value", v).children(judgeLabel(v) || v || label))) : label)))),
            h.tbody.children(
              visible.map(render),
              visible.length ? null : h.tr.key("empty").class("row-rhythm-1").children(
                h.td.class("text-dim").attr("colspan", String(headers.length)).children(empty)),
              PlaceholderRows(h, { columns: headers.length, count: size - (visible.length || 1), rhythm: "match", startIndex: visible.length || 1 }),
            ),
          ),
        ),
      ),
    );
  };

  const symbol = (label: string, unit: string, job?: Item) => h.div.attr("title", label + " · " + unit).class("min-w-0 truncate").children(
    job ? h.a.class("block truncate text-fg hover:underline").attr("href", href(job.id)).children(label) : label,
    job?.thinking && job.unit === unit && job.symbol === label ? h.div.class("text-[10px] text-dim").children(job.thinking) : null,
    job && labels.has(job.id) && job.unit === unit && job.symbol === label
      ? h.div.class("whitespace-normal text-[10px] text-soft").children(labels.get(job.id)!) : null,
    job?.importFile || job?.recheckOf || job?.repairOf || job?.searchSolved ? h.div.class("truncate text-[10px] text-dim").attr("title", originLabel(job)).children(originLabel(job)) : null,
    job && displayClass(job) && job.unit === unit && job.symbol === label ? h.div.class("truncate text-[10px] text-dim")
      .attr("title", job.hint || judgeLabel(displayClass(job))).children(judgeLabel(displayClass(job))) : null);
  const cell = (value: string, tone = "text-soft", hint = value) =>
    h.td.class("text-right tabular-nums " + tone).attr("title", hint).children(value);
  return h.div.class("grid items-start border-b border-line @min-[940px]:grid-cols-3").children(
    table("confirmed", "Confirmed", count + gainCount + breakages.length, {
      Matches: matches, Gains: gains, Breakages: breakages,
    }, ["Symbol", "Before", "After"], c => {
      const tr = h.tr.key(JSON.stringify([s.generation ?? s.instance, c.seq, c.unit, c.symbol])).class("row-rhythm-1");
      const name = symbol(c.symbol, c.unit, c.job);
      if (!c.changes || (!c.repair && c.changes.length === 1)) return tr.children(
        h.td.children(name), cell(score(c.before)), cell(score(c.after), c.after < c.before ? "text-down" : "text-up"));
      const drops = c.changes.filter(d => d.after < d.before).length;
      const grid = "grid grid-cols-[minmax(0,1fr)_5rem_5rem] items-center text-right tabular-nums";
      return tr.children(h.td.attr("colspan", "3").children(
        h.div.class(grid).children(h.div.class("text-left").children(name),
          h.span.class("text-soft").children(score(c.before)), h.span.class("text-up").children(score(c.after))),
        h.details.children(
          h.summary.class("whitespace-normal normal-case tracking-normal").children(
            c.repair ? repairLabel(c.changes.filter(nearer).length) : finishedLabel(c.changes.filter(finished).length),
            drops ? h.span.class("text-down").children(" · " + drops + " declined") : null),
          c.changes.map(d => h.div.key(JSON.stringify([d.unit, d.symbol])).class(grid + " border-t border-line pt-1").children(
            h.span.class("whitespace-normal wrap-anywhere text-left text-soft").children(d.unit + " · " + d.symbol),
            h.span.class("text-soft").children(score(d.before)),
            h.span.class(d.after < d.before ? "text-down" : "text-up").children(score(d.after)))),
        ),
      ));
    }, s.state === "unavailable" ? "Build history unavailable" : !s.builds.length ? "No full build recorded" : "No measured changes in this group",
    { Matches: count, Gains: gainCount }),
    table("results", "Results", done.length, {
      All: verdict ? done.filter(r => result(r) === verdict || displayClass(r) === verdict ||
        (verdict === "natural" && r.verdict === verdict && !corrections.has(r.id))) : done,
      Saved: done.filter(r => r.final !== null),
      Failed: done.filter(r => r.status === "failed"),
    }, ["Symbol", "Saved", "Result"], r =>
      h.tr.key(r.id).class("row-rhythm-1").children(
        h.td.children(symbol(r.symbol, r.unit, r)), cell(score(r.final)),
        cell(result(r), r.status === "withdrawn" || r.status === "held" ? "text-warn" : r.status === "failed" ? "text-down" : "text-soft",
          r.status === "withdrawn" ? withdrawalReason(r) : r.reason || result(r))),
    "No worker results in this group"),
    table("active", "Active", active.length, {
      All: active, "Quiet ≥3m": active.filter(quiet), Box: active.filter(r => r.wait === "box"), Gateway: active.filter(r => r.wait === "gateway"),
    }, ["Function", "Best test", "Elapsed"], (r, i) =>
      h.tr.key(r.id).class("row-rhythm-1 " + (i % 2 ? "entry-alt" : "")).children(
        h.td.attr("title", [r.symbol, r.unit, originLabel(r), r.integration?.reason, r.reason].filter(Boolean).join(" · ")).children(
          h.a.class("block truncate text-fg hover:underline").attr("href", href(r.id))
            .children((s.inferred ? "" : r.place + " · ") + r.symbol),
          h.div.class("truncate text-[10px] " + (quiet(r) || r.wait ? "text-warn" : "text-dim")).children(
            (r.thinking ? r.thinking + " · " : "") + (r.recheckOf ? "Recheck · " : r.importFile ? "Import · " : "") + (!r.wait && awayFromTools(s, r) ? r.replies + " replies · No tool" : r.step)),
          r.integration?.reason ? h.div.class("truncate text-[10px] text-warn").children("Refused · " + r.integration.reason) : null),
        cell(score(r.best), "text-soft", r.tests + " tests · Initial " + score(r.initial) +
          (r.lastTest ? " · Last test " + elapsed(s.now - r.lastTest) + " ago" : "")),
        cell(elapsed(s.now - r.started), quiet(r) ? "text-down" : "text-dim", "Last activity " + elapsed(s.now - r.last) + " ago")),
    "No active workers in this group"),
  );
}
