import type { Html } from "@effect/ui/html";
import type { JournalState } from "@/components/app/journal";
import { InfoRows, PanelTitle } from "@/components/primitives";
import { num } from "@/lib/format";
import { activity, awayFromTools, stamp, summary, uniqueTargets } from "@/pages/workspace/harness/journalSummary";

export function JournalDetails<M>(h: Html.H<M>, journal: JournalState) {
  const s = journal.snapshot;
  if (!s) return h.p.class("p-3 text-dim").children("Reading journal…");
  const { active, finished, saved, checked, held, measured, below100, corrections, corrected } = summary(s);
  const base = s.builds[0]?.result;
  const job = journal.key.startsWith("job=") ? s.rows[0] : undefined;
  const jobs = (n: number) => num(n) + (n === 1 ? " job" : " jobs");
  const section = (title: string, rows: [string, string][]) =>
    h.section.key(title).class("border-b border-line p-3 text-xs").children(
      PanelTitle(h, { children: title }), InfoRows(h, { rows }));
  return h.div.children(
    job ? section("Worker", [
      ["Function", job.symbol], ["Unit", job.unit], ["Source", job.source],
      ...(job.thinking ? [["Thinking", job.thinking] as [string, string]] : []),
      ["Started", stamp(job.started)], ["Last event", stamp(job.last)], ["Status", job.ended ? job.status : job.step],
    ]) : section("Now", [
      ["Journal", activity(s)], ["Last event", s.last ? stamp(s.last) : "None"],
      ["Active", num(active.length)], ["Quiet ≥3m", num(active.filter(r => s.now - r.last >= 180_000).length)],
      ["No tools ≥3m", num(active.filter(r => awayFromTools(s, r)).length)],
      ["Slots", s.lead ? num(s.lead.workers) : s.inferred ? "Inferred from overlap" : num(s.places)],
      [s.lead ? "Targets waiting" : "Last queue", s.lead ? num(s.lead.waiting) : s.waiting === null ? "Not recorded" : num(s.waiting) + " at last start"],
      ["Held", jobs(held)],
      ["Waiting for box", num(active.filter(r => r.wait === "box").length)],
      ["Gateway retry", num(active.filter(r => r.wait === "gateway").length)],
    ]),
    !job ? section("Finished jobs · " + journal.range, [
      ["Jobs", num(finished.length)], ["Functions", num(uniqueTargets(finished))],
      ["Tests", num(finished.reduce((n, r) => n + r.tests, 0))],
      ["100% tests", num(finished.reduce((n, r) => n + r.perfectTests, 0))],
      ["100% checks", jobs(checked.length)],
      ["Natural", s.gate ? num(uniqueTargets(saved)) + " saved functions" : "Not recorded"],
      ["Nudges", s.gate ? jobs(finished.filter(r => r.verdict === "nudge").length) : "Not recorded"],
      ["Unsure", s.gate ? jobs(finished.filter(r => r.verdict === "unsure").length) : "Not recorded"],
    ]) : null,
    measured ? section("Combined build · GMSJ01", [
      [s.recorded ? "Run time" : "Measured", stamp(measured.latest.at)],
      ["Baseline", base && "revision" in base && base.revision ? base.revision.slice(0, 12) : "Unknown"],
      [s.judgePending ? "Exact · not final" : "Exact", num(measured.latest.result.exact) + " / " + num(measured.latest.result.total)],
      ["Below 100%", num(below100)],
      ["Code bytes", num(measured.latest.result.matchedBytes) + " / " + num(measured.latest.result.codeBytes)],
      ...(corrections.length ? [["Audit corrections", num(corrections.length)] as [string, string]] : []),
      [corrected.length ? "Other declines" : "Declines", num(measured.drops.length - corrected.length)],
      ["Refused", num(measured.refused.length)], ["Duplicates", num(measured.duplicates.length)],
    ]) : null,
    section("Tokens · " + journal.range, [
      ["New input", num(s.tokens.input)], ["Cached input", num(s.tokens.cached)], ["Output", num(s.tokens.output)],
    ]),
  );
}
