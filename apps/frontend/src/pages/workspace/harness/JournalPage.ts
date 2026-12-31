/** Read-only journal data in the game workspace. The normal server keeps its operator controls. */
import { UiSchema, type View } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { Button, EmptyState, InfoRows, PageHeader, PanelSection, PanelTitle } from "@/components/primitives";
import { num } from "@/lib/format";
import { WorkspacePageEvents, WorkspacePageProps, workspaceRoute } from "../_lib/page";
import { WORKSPACE_SECTIONS, WorkspaceSection } from "@/routing";
import { EngineTrace } from "../trace/EngineTrace";
import { EngineProgressPanel } from "./subphases/run/components/progress-panel";
import { EngineWorkTables } from "./subphases/run/components/work-tables";
import { TabButton } from "./subphases/run/components/work-tables/WorkTables";
import { activity, approvedFalls, auditJobs, auditLabel, buildQueue, codePercent, codeRightLabel, codeRightResults, partialLabel, partialLabels, correctionLabel, finished, finishedLabel, formatScore, gateLabel,
  heldReason, judgeAnswers, lastHour, nearer, originLabel, publishedRepairs, repairedFacts, repairLabel, reviewGroups, reviewLabels, sharedRepair, signed, stamp, summary, uniqueTargets, verificationLabel,
  scoreChange, withdrawalReason, type Snapshot } from "./journalSummary";

const reviewFilters = ["all", "held", "rule", "reviewer"] as const;
const ReviewFilter = Schema.Literals(reviewFilters);
const Message = UiSchema.TaggedEnum({
  Search: { text: Schema.String },
  Filter: { filter: Schema.String },
  Review: { review: ReviewFilter },
  Metric: { code: Schema.Boolean },
  Range: { range: Schema.String },
  Open: { section: WorkspaceSection, history: Schema.Boolean },
});
const definition = Html.component({
  name: "JournalPage", props: WorkspacePageProps, events: WorkspacePageEvents, message: Message,
  model: Schema.Struct({ text: Schema.String, filter: Schema.String, review: ReviewFilter, code: Schema.Boolean }),
});

type Link = (id: string) => string;
const finishedJobs = (n: number) => num(n) + (n === 1 ? " job finished" : " jobs finished");

function leadSummary<M>(h: Html.H<M>, s: Snapshot, href: Link) {
  if (!s.lead) return null;
  const { latest, queued, waiting, waitingImports, batches } = s.lead;
  const hour = lastHour(s);
  const sources = [
    hour.imports ? num(hour.imports) + (hour.imports === 1 ? " import" : " imports") : "",
    hour.rechecks ? num(hour.rechecks) + (hour.rechecks === 1 ? " recheck" : " rechecks") : "",
  ].filter(Boolean).join(", ");
  const group = (title: string, entries: typeof batches) => !entries.length ? null :
    h.details.key(title).class("min-w-0").children(
      h.summary.class("cursor-pointer text-soft hover:text-fg").children(title + " (" +
        num(entries.reduce((n, b) => n + b.total, 0)) + " · " +
        num(entries.reduce((n, b) => n + b.waiting, 0)) + " waiting)"),
      h.div.class("mt-2 max-h-64 overflow-auto").children(entries.map(b =>
        h.div.key(b.recheckOf ?? b.importFile!).class("border-t border-line py-1.5 wrap-anywhere").children(
          b.recheckOf ? h.a.class("underline").attr("href", href(b.recheckOf))
            .children(s.rows.find(r => r.id === b.recheckOf)?.symbol ?? "Original job") : b.importFile,
          h.span.class("text-dim").children(" · " + num(b.total) + " total · " + num(b.waiting) + " waiting · " +
            num(b.active) + " active · " + num(b.done) + " processed" + (b.obsolete ? " · " + num(b.obsolete) + " obsolete" : "") +
            (b.removed ? " · " + num(b.removed) + " removed" : "")),
        ))),
    );
  const targets = (title: string, rows: typeof latest, total?: number) => h.details.key(title).class("min-w-0").children(
    h.summary.class("cursor-pointer text-soft hover:text-fg").children(
      title + " (" + rows.length + (total === undefined ? "" : " of " + num(total)) + ")"),
    h.div.class("mt-2 max-h-64 overflow-auto").children(rows.map(t =>
      h.div.key(String(t.id)).class("border-t border-line py-1.5 wrap-anywhere").children(
        h.span.class("text-dim").children("#" + t.id + " · " + t.state + " · " + (t.effort ? t.effort + " · " : "")),
        t.job ? h.a.class("underline").attr("href", href(t.job)).children(t.symbol) : h.strong.children(t.symbol),
        h.span.class("text-dim").children(" · " + t.unit + (t.recheckOf ? " · Patch recheck" : t.importFile ? " · Import · " + t.importFile : "")),
        h.div.class("text-soft").children(t.note || "No note"),
      ))),
  );
  return h.div.key("lead").class("grid gap-2 border-b border-line px-3 py-2 text-xs").children(
    h.div.class("flex flex-wrap items-baseline gap-x-3 gap-y-1 text-soft").children(
      h.strong.class("text-fg").children("Last hour"),
      h.span.class(hour.rate === null ? "text-dim" : hour.rate < 0 ? "text-down" : "text-up")
        .attr("title", "Net change in exact functions in full builds over the last 60 minutes")
        .children(hour.rate === null ? "Full-build rate unavailable" : signed(hour.rate) + " exact functions/h"),
      hour.rate !== null ? h.span.children(signed(hour.rate - hour.fromImports - hour.fromRechecks - hour.fromSearch - hour.fromAudit - hour.unknown) + " from workers · " +
        signed(hour.fromImports) + " from imports" + (hour.fromRechecks || hour.rechecks ? " · " + signed(hour.fromRechecks) + " from rechecks" : "") +
        (hour.fromAudit ? " · " + signed(hour.fromAudit) + " from audit corrections" : "") +
        (hour.fromSearch || hour.searches ? " · " + signed(hour.fromSearch) + " from search" : "") +
        (hour.unknown ? " · " + signed(hour.unknown) + " unknown" : "")) : null,
      h.span.children(finishedJobs(hour.jobs) + (sources ? " (" + sources + ")" : "")),
      h.span.children(num(hour.natural) + " natural functions"),
      h.span.children(num(hour.nudges) + " nudges"),
      hour.searches ? h.span.children(num(hour.searches) + " solved by search") : null,
      h.span.children(num(hour.failed) + " failed"),
      h.span.children(num(hour.interrupted) + " interrupted"),
    ),
    latest.length ? h.div.class("grid gap-2 @min-[650px]:grid-cols-2").children(
      targets("Latest additions", latest),
      waiting ? targets("Waiting targets", queued, waiting) : null,
      batches ? group("File imports", batches.filter(b => b.importFile)) :
        waitingImports ? h.span.class("text-dim").children(num(waitingImports) + (waitingImports === 1 ? " queued import" : " queued imports")) : null,
      batches ? group("Patch rechecks", batches.filter(b => b.recheckOf)) : null,
    ) : null,
  );
}

function history<M>(h: Html.H<M>, s: Snapshot, href: Link) {
  const jobs = new Map(s.rows.map(r => [r.id, r]));
  const missing = new Set(s.buildIssues?.filter(b => b.missing.includes("function changes")).map(b => b.seq));
  const gaps = (s.buildIssues ?? []).filter(b => b.kind !== "details").map(b => ({ ...b, result: {
    reason: b.kind === "refusal" ? "Refused · reason unavailable" : "Full-build measurement unavailable",
    declines: undefined,
  } }));
  const rows = [...s.builds, ...gaps].filter(b => b.at >= s.since).sort((a, b) => b.seq - a.seq);
  if (!rows.length) return EmptyState(h, { children: s.state === "unavailable" ? "Build history unavailable." : "No builds in this period." });
  return h.div.class("min-w-0 overflow-auto border border-line bg-card").children(
    h.table.class("min-w-[800px]").children(
      h.thead.children(h.tr.children([s.recorded ? "Run time" : "Measured", "Patch", "Exact", "Matched code", "Changes"].map(label =>
        h.th.key(label).children(label)))),
      h.tbody.children(rows.map(({ at, job, seq, result }) => {
        const approved = "report" in result ? approvedFalls(result) : [];
        const facts = "report" in result ? repairedFacts(result) : "";
        return h.tr.key(String(seq)).class("row-rhythm-1").children(
          h.td.children(stamp(at) + (!s.afterRun && s.recorded && (!job || jobs.get(job)?.afterRun) ? " · Recorded" : "")),
          h.td.children(job ? h.a.attr("href", href(job)).class("text-fg hover:underline").children("#" + seq + " · " + (jobs.get(job)?.symbol ?? "Job")) : "Baseline",
            job && jobs.has(job) ? h.div.class("whitespace-normal wrap-anywhere text-dim").children(originLabel(jobs.get(job)!)) : null),
          "reason" in result ? h.td.attr("colspan", "3").class("whitespace-normal break-words text-warn").children(
            result.reason,
            result.declines?.map((c, i) => h.div.key(String(i)).class("text-down")
              .children(c.unit + " · " + c.symbol + " " + formatScore(c.before) + " → " + formatScore(c.after))),
          ) : [
            h.td.key("exact").children(num(result.exact)),
            h.td.key("code").children(codePercent(result).toFixed(3) + "%"),
            h.td.key("changes").class("whitespace-normal break-words").children(h.details.children(
              h.summary.class("cursor-pointer").children(result.auditProof ? auditLabel + " · " : null,
                missing.has(seq) ? "Function changes unavailable" : result.codeRight || result.codeGain ? partialLabel(result)
                : sharedRepair(result) ? repairLabel(result.changes.filter(nearer).length)
                : result.changes.some(finished) ? finishedLabel(result.changes.filter(finished).length)
                : num(result.changes.length) + " changed",
                facts ? " · " + facts : null,
                approved.length ? h.span.class("text-warn").children(" · Approved falls · " + approved.length) : null),
              result.changes.map((c, i) => h.div.key(String(i)).class(c.after < c.before ? "text-down" : "text-up")
                .children((result.auditProof ? scoreChange(c) : c.unit + " · " + c.symbol + " " + formatScore(c.before) + " → " + formatScore(c.after)) +
                  (approved.includes(c) ? " · Approved fall · stack only" : ""))),
              h.div.class("break-all text-dim").children("Report " + result.report),
            )),
          ],
        );
      })),
    ),
  );
}

function jobList<M>(h: Html.H<M>, s: Snapshot, href: Link, text: string, search: View.Content<M>,
  reviews?: { selected: typeof ReviewFilter.Type; select: (key: typeof ReviewFilter.Type) => M }) {
  const repairs = publishedRepairs(s);
  const corrections = auditJobs(s);
  const labels = partialLabels(s);
  const origin = (r: Snapshot["rows"][number]) => labels.has(r.id) ? labels.get(r.id) + " · " + originLabel(r) : repairs.has(r.id)
    ? "Shared repair · " + (r.repairOf ? "Worker" : originLabel(r)) : originLabel(r);
  const gate = (r: Snapshot["rows"][number]) => {
    if (corrections.has(r.id)) return auditLabel;
    const label = gateLabel(r) || r.verdict || (r.exact ? "No verdict" : "–");
    const reason = r.status === "withdrawn" ? withdrawalReason(r) : heldReason(r) || r.audit?.reason || r.fakeReason;
    const answers = judgeAnswers(r);
    if (!reason && !r.hint && !answers.length) return label;
    return h.details.children(
      h.summary.class("cursor-pointer normal-case tracking-normal " + (r.verdict === "natural" ? "text-soft" : "text-warn"))
        .children(label, r.readings?.second ? " · 2 judges" : null),
      reason ? h.div.class("mt-1 text-soft").children(reason) : null,
      answers.map((answer, i) => h.div.key(String(i)).class("mt-2 max-h-36 overflow-auto text-soft")
        .attr("tabindex", "0").children(answer)),
      r.audit?.from ? h.a.class("underline").attr("href", href(r.audit.from)).children("Original judge answers") : null,
      r.hint ? h.div.class("mt-1 text-soft").children("Hint · " + r.hint) : null,
    );
  };
  const query = text.trim().toLowerCase();
  const all = s.rows.filter(r => (!reviews || r.exact || r.verdict) && (r.ended === null || r.ended >= s.since) &&
    [r.unit, r.symbol, r.source, r.id, r.verdict, r.status, r.judgeClass, corrections.has(r.id) ? auditLabel : gateLabel(r), origin(r)]
      .join(" ").toLowerCase().includes(query))
    .sort((a, b) => Number(Boolean(a.ended)) - Number(Boolean(b.ended)) || b.last - a.last);
  const groups = reviews && reviewGroups(all);
  const rows = groups ? groups[reviews.selected] : all;
  const controls = groups ? h.div.class("flex flex-wrap items-center gap-2").children(
    search,
    h.span.class("text-xs text-dim").children("Latest verdict per job"),
    h.div.attrs({ role: "tablist", "aria-label": "Latest verdict per job" }).class("flex min-w-0 flex-wrap").children(
      reviewFilters.map(key => TabButton(h, {
        label: reviewLabels[key] + " (" + num(groups[key].length) + ")", active: key === reviews.selected,
        className: "min-w-0", onClick: reviews.select(key),
      }).key(key)),
    ),
  ) : search;
  return [controls, h.div.class("min-w-0 overflow-auto border border-line bg-card").children(
    h.table.class("min-w-[800px]").children(
      h.thead.children(h.tr.children(
        h.th.class("w-44").children("Last event"), h.th.children("Function"), h.th.class("w-16").children("Tests"),
        h.th.class("w-24").children("Best test"), h.th.class("w-20").children("Saved"), h.th.children("Gate"),
        h.th.class("w-28").children("Job"),
      )),
      h.tbody.children(rows.map(r => h.tr.key(r.id).class("row-rhythm-1").children(
        h.td.children(stamp(r.last)), h.td.children(h.a.attr("href", href(r.id)).attr("title", r.symbol).class("text-fg underline").children(r.symbol),
          r.thinking ? h.span.class("text-dim").children(" · " + r.thinking) : null,
          r.importFile || r.recheckOf || r.repairOf || r.searchSolved || repairs.has(r.id) || labels.has(r.id)
            ? h.div.class("whitespace-normal wrap-anywhere text-dim").children(origin(r)) : null),
        h.td.children(num(r.tests)), h.td.children(formatScore(r.best)), h.td.children(formatScore(r.final)),
        h.td.class("whitespace-normal wrap-anywhere").children(gate(r)),
        h.td.class(r.status === "withdrawn" ? "text-warn" : "").children(r.ended === null ? r.step : r.status),
      ))),
    ),
    rows.length ? null : EmptyState(h, { children: "No jobs in this selection." }),
  )];
}

export const JournalPage = definition.make({
  init: () => ({ text: "", filter: "", review: "all", code: false }),
  update: {
    Search: ($, { text }) => $.evolve({ text, filter: "" }),
    Filter: ($, { filter }) => $.evolve({ filter }),
    Review: ($, { review }) => $.evolve({ review }),
    Metric: ($, { code }) => $.evolve({ code }),
    Range: ($, { range }) => $.emit(WorkspacePageEvents.RequestedRange({ range })),
    Open: ($, { section, history }) => $.emit(WorkspacePageEvents.RequestedNavigate({
      route: { kind: "workspace", section, ...(history ? { harnessSub: "artifacts" as const } : {}) },
    })),
  },
  view: (h, model) => {
    const route = workspaceRoute(h.props.route);
    const journal = h.props.journal;
    const s = journal?.snapshot;
    if (!s) return h.p.class("p-4 text-dim").attr("role", "status").children(journal?.offline ? "Waiting for the journal…" : "Reading journal…");
    const { section } = route;
    const isHistory = route.harnessSub === "artifacts";
    const detail = route.harnessDetail?.kind === "attempt";
    const job = detail ? s.rows[0] : undefined;
    const href = (id: string) => "/harness/run/attempt/" + encodeURIComponent(id) + "?range=" + journal.range;
    const open = (section: WorkspaceSection, history = false) => Message.Open({ section, history });
    const { measured, below100, active, finished, saved, checked, held, models, corrections, corrected } = summary(s);
    const codeRight = codeRightResults(s);
    const repairs = measured?.points.filter(b => sharedRepair(b.result)).length;
    const falls = measured?.points.flatMap(b => {
      const approved = approvedFalls(b.result);
      return approved.length ? [{ ...b, approved }] : [];
    }) ?? [];
    const approved = falls.reduce((sum, b) => sum + b.approved.length, 0);
    const otherDrops = (measured?.drops.length ?? 0) - approved - corrected.length;
    const metric = measured?.latest.result;
    const { pending, reasons, otherRefusals } = buildQueue(s);
    const title = WORKSPACE_SECTIONS.find(i => i.id === section)?.label ?? "Harness";
    const choose = (label: string, code: boolean) => Button(h, {
      children: label, onClick: Message.Metric({ code }), tone: model.code === code ? "primary" : "default",
    });
    const search = h.input.attr("type", "search").attr("aria-label", "Find function").attr("placeholder", "Find function…")
      .class("min-w-0 w-44 max-w-full").value(model.text).on("input", ({ value }) => Message.Search({ text: value }));
    const chart = () => h.div.key("progress").class("min-w-0 overflow-hidden border border-line bg-panel").children(
      h.div.class("flex flex-wrap items-center justify-between gap-2 px-3 py-2").children(
        h.div.class("flex flex-wrap items-baseline gap-2").children(
          PanelTitle(h, { className: "mb-0", children: model.code ? "Full build · Matched code" : "Full build" }),
          metric && measured ? h.strong.class("text-sm tabular-nums text-fg").children(
            model.code ? codePercent(metric).toFixed(3) + "%" : metric.exact.toLocaleString() + " / " + metric.total.toLocaleString(),
          ) : null,
          measured?.points.length ? h.span.class((model.code ? measured.code : measured.exact) < 0 ? "text-down" : "text-up")
            .children(model.code ? signed(measured.code, 3) + " pp" : signed(measured.exact)) : null,
          metric && s.judgePending ? h.span.class("text-xs text-warn").children("Not final · judge still checking") : null,
        ),
        h.div.class("flex gap-2").children(choose("Exact", false), choose("Code %", true)),
      ),
      measured ? EngineProgressPanel(h, { builds: s.builds, since: s.since, byCode: model.code })
        : EmptyState(h, { children: s.state === "unavailable" ? "Build history unavailable." : "No combined build measured yet." }),
      h.div.class("flex flex-wrap items-center gap-3 px-3 py-2 text-[11px] text-dim").children(
        measured ? h.span.children((measured.points.length ? "" : "No builds in range · ") +
          (s.recorded || (s.correction && measured.latest.seq <= s.correction.through) ? "Run time " : "Measured ") + stamp(measured.latest.at)) : null,
        measured && s.now - measured.latest.at > 3_600_000 ? h.span.class("text-warn").children("Over an hour old") : null,
        below100 !== null ? h.span.children(below100.toLocaleString() + " below 100% (includes stack-only differences)") : null,
        measured ? h.span.class("text-soft").children(codeRightLabel + " · " + num(codeRight.count) +
          " in game, not exact" + (codeRight.bytes ? " · " + num(codeRight.bytes) + " bytes" : "")) : null,
        repairs ? h.button.attr("type", "button").class("text-soft hover:underline")
          .on("click", open("harness", true)).children(num(repairs) + (repairs === 1 ? " shared repair" : " shared repairs")) : null,
        held ? h.details.class("min-w-0").children(
          h.summary.class("cursor-pointer text-warn normal-case tracking-normal").children(num(held) + " held for audit"),
          s.rows.filter(r => r.status === "held").map(r => h.div.key(r.id).class("mt-1 wrap-anywhere").children(
            h.a.attr("href", href(r.id)).class("text-fg underline").children(r.symbol), " · " + heldReason(r))),
        ) : h.span.children("0 held for audit"),
        h.span.class(pending ? "text-warn" : "text-dim").children(pending === null ? "Queue unknown" : num(pending) + " awaiting build"),
        measured ? h.button.attr("type", "button").class(reasons ? "text-warn hover:underline" : "text-dim hover:underline")
          .on("click", open("harness", true)).children(num(measured.refused.length + otherRefusals) + " refused" + (reasons ? " · " + reasons : "")) : null,
        approved ? h.details.class("min-w-0").children(
          h.summary.class("cursor-pointer text-warn normal-case tracking-normal").children("Approved falls · " + num(approved)),
          falls.toReversed().map(b => {
            const r = s.rows.find(r => r.id === b.job);
            return h.div.key(String(b.seq)).class("mt-2 wrap-anywhere").children(
              h.a.attr("href", href(b.job)).class("text-fg underline").children("#" + b.seq + " · " + (r?.importFile || r?.symbol || "Patch")),
              " · " + stamp(b.at) + " · " + num(b.approved.length) + " reopened",
              b.approved.map((c, i) => h.div.key(String(i)).class("text-down")
                .children(c.unit + " · " + c.symbol + " · 100% → " + formatScore(c.after) + " · stack only")));
          }),
        ) : measured ? h.span.children("Approved falls · 0") : null,
        corrections.length ? h.details.key("audit-corrections").class("min-w-0").children(
          h.summary.class("cursor-pointer text-soft normal-case tracking-normal").children(
            "Audit corrections · " + num(corrections.length) + " · " + num(corrected.filter(c => c.before === 100).length) + " reopened"),
          corrections.toReversed().map(b => h.div.key(String(b.seq)).class("mt-2 wrap-anywhere").children(
            h.a.attr("href", href(b.job)).class("text-fg underline").children("#" + b.seq + " · " + auditLabel),
            " · " + stamp(b.at) + " · " + num(b.result.exact) + " exact",
            b.losses.map((c, i) => h.div.key(String(i)).children(scoreChange(c))),
          )),
        ) : null,
        otherDrops > 0 ? h.span.class("text-down")
          .children(num(otherDrops) + (approved || corrected.length ? " other declines" : " declines")) : null,
        !s.gate && s.builds.length > 1 ? h.span.children("Separate review · No gate verdicts in journal") : null,
      ),
    );
    const content = () => {
      if (detail) return job ? EngineTrace(h, { s, job, href }) : EmptyState(h, { children: "Job not found." });
      if (section === "knowledge") return PanelSection(h, { children: [
        PanelTitle(h, { children: "Recent lessons, facts, links, and follow-ups" }),
        s.library?.length ? h.div.children(s.library.map((row, i) =>
          h.details.key(String(i)).class("border-t border-line py-2").children(
            h.summary.class("cursor-pointer").children(String(row.id) + " · " + String(row.symbol)),
            h.pre.class("whitespace-pre-wrap break-words").children(JSON.stringify(row, null, 2))))) : "No records available.",
      ] });
      if (section === "agents" || section === "trace" || section === "reviews") return [
        ...(s.prompts ?? []).map((p, i) => h.details.key(String(i)).class("border border-line p-3 text-soft").children(
          h.summary.class("cursor-pointer").children(["Worker prompt", "Write-up prompt", "Reviewer prompt"][i]),
          h.pre.class("whitespace-pre-wrap break-words").children(p))),
        ...jobList(h, s, href, model.text, search, section === "reviews" ? {
          selected: model.review, select: review => Message.Review({ review }),
        } : undefined),
      ];
      if (section === "overview") return [
        chart(),
        InfoRows(h, { rows: [
          ["Active", num(active.length) + " workers"],
          ...(models ? [["Worker model", models] as [string, string]] : []),
          ["Finished", num(finished.length) + " jobs on " + num(uniqueTargets(finished)) + " functions"],
          ["100% tests", num(finished.reduce((sum, r) => sum + r.perfectTests, 0)) + " attempts in finished jobs"],
          ["100% checks", num(uniqueTargets(checked)) + " functions passed a compiler check"],
          ["Held", num(held) + " awaiting audit"],
          ["Natural", s.gate ? num(uniqueTargets(saved)) + " saved functions" : "Gate not recorded"],
          ["Full build", metric ? metric.matchedBytes.toLocaleString() + " / " + metric.codeBytes.toLocaleString() + " matched code bytes" : "Not measured"],
        ] }),
        Button(h, { children: "Build history", onClick: open("harness", true) }),
      ];
      if (isHistory) return history(h, s, href);
      return [
        chart(),
        h.div.key("work").class("min-w-0 border border-line bg-panel").children(
          leadSummary(h, s, href),
          h.div.class("flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2 text-xs text-soft").children(
            h.div.class("flex flex-wrap items-center gap-3").children(
              h.strong.class("text-up").children(num(active.length) + " active"),
              s.lead?.perFile ? h.span.children("Limit " + num(s.lead.perFile) + " per file") : null,
              active.some(r => r.importFile) ? h.span.children(num(active.filter(r => r.importFile).length) + " importing") : null,
              active.some(r => r.recheckOf) ? h.span.children(num(active.filter(r => r.recheckOf).length) + " rechecking") : null,
              models ? h.span.class("text-fg").children(models) : null,
              h.span.children(finishedJobs(finished.length)),
              h.span.children(num(checked.length) + " compiler-checked at 100%"),
              s.gate ? h.span.children(num(uniqueTargets(saved)) + " natural") : !measured || s.builds.length <= 1 ? h.span.children("Gate not recorded") : null,
            ), search,
          ),
          EngineWorkTables(h, { s, href, text: model.text, filter: model.filter, onFilter: filter => Message.Filter({ filter }) }),
        ),
      ];
    };
    const recording = s.afterRun ? " · Gate and builds added after the run"
      : !detail && s.recorded ? " · Gate and builds added after the run for " + num(s.recorded) + " earlier jobs" : "";
    return h.div.class("contents").children(
      PageHeader(h, {
        kicker: job?.unit ?? "Super Mario Sunshine",
        title: job?.symbol ?? title,
        right: Button(h, { onClick: detail || section !== "harness" ? open("harness") : open("agents"),
          children: detail || section !== "harness" ? "Run" : "Agents" }),
      }).key("header"),
      h.div.key("body").class("@container grid auto-rows-max min-h-0 flex-1 content-start gap-4 overflow-auto p-4").children(
        !detail && section !== "knowledge" ? h.nav.attr("aria-label", "Harness views").class("flex flex-wrap items-center gap-2").children(
          section === "harness" ? [
            Button(h, { children: "Run", tone: !isHistory ? "primary" : "default", onClick: open("harness") }),
            Button(h, { children: "History", tone: isHistory ? "primary" : "default", onClick: open("harness", true) }),
          ] : null,
          h.span.class("ml-auto text-[11px] text-dim").children(activity(s) + (s.last ? " · " + stamp(s.last) : "") + recording),
          h.select.attr("aria-label", "Period").class("w-auto").value(journal.range).on("change", ({ value }) => Message.Range({ range: value }))
            .children([["all", "All time"], ["day", "Last 24h"], ["today", "Today"], ["hour", "Last hour"]].map(([key, label]) =>
              h.option.key(key!).attr("value", key).children(label))),
        ) : recording ? h.span.class("text-[11px] text-dim").children(activity(s) + recording) : null,
        s.correction && !detail && (section === "harness" || section === "overview")
          ? h.div.key("correction").class("border-l-2 border-line2 pl-3 text-xs text-soft").children(correctionLabel(s)) : null,
        s.buildIssues?.length ? h.details.key("buildIssues").class("min-w-0 text-xs text-warn").children(
          h.summary.class("cursor-pointer normal-case tracking-normal").children(
            "Build #" + s.buildIssues[0]!.seq + " · " + s.buildIssues[0]!.missing + " unavailable" +
            (s.buildIssues.length > 1 ? " · " + (s.buildIssues.length - 1) + " more" : "") +
            (s.buildIssues.some(b => b.kind === "measurement") ? " · Showing last readable measurements" : "")),
          s.buildIssues.map(b => h.div.key(String(b.seq)).class("mt-1").children(
            "#" + b.seq + " · " + stamp(b.at) + " · " + b.missing + " unavailable")),
        ) : null,
        s.verification !== undefined && !detail && (section === "harness" || section === "overview")
          ? h.details.key("verification").class("min-w-0 text-xs").children(
            h.summary.class("cursor-pointer " + (s.verification?.blockedAt ? "text-down" : !s.verification || s.verification.failures ? "text-warn" : "text-soft"))
              .children(verificationLabel(s, measured?.latest.seq)),
            s.verification?.recent.map(c => h.div.key(String(c.id)).class("mt-1 break-words border-t border-line py-1 text-dim")
              .children(stamp(c.at) + " · " + (c.manual ? "Manual" : "Automatic") + " · #" + c.build + " · " +
                c.revision.slice(0, 12) + " · " + c.status + (c.ms ? " · " + (c.ms / 1000).toFixed(1) + "s" : "") +
                (c.differences ? " · " + c.differences + " differences" : ""))),
          ) : null,
        content(),
      ),
    );
  },
});
