import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { TestProgressPanel } from "../harness/subphases/run/components/progress-panel";
import { approvedFalls, auditFalls, auditLabel, codeRightLabel, partialLabel, finished, finishedLabel, formatScore, gateLabel, heldReason, judgeAnswers, nearer, originLabel, repairedFacts, repairLabel, reviewLabel, scoreChange, sharedRepair, stamp, withdrawalReason,
  workerModel, type Item, type Snapshot } from "../harness/journalSummary";
import { InfoRows, PanelSection, PanelTitle, Pill } from "@/components/primitives";
import { asArray, asObject, text } from "@/lib/format";

type Props = { s: Snapshot; job: Item; href: (id: string) => string };

const pct = (n: unknown) => formatScore(typeof n === "number" ? n : null);
const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const time = (at: number) => clock.format(at);

export function compilerDeclines(falls: unknown) {
  return asArray(falls).map(asObject).map(f => {
    const kind = f.change === "frame" ? "Stack offset" : f.change === "code" ? "Code" : "Type not recorded";
    return kind + " · " + f.unit + " · " + f.function + " " + pct(f.from) + " → " + pct(f.to) + " · " + f.bytes + " bytes";
  });
}

// The pending event names the measured parts even if the final verdict omits
// that list. The two answers are independent and can arrive in different orders.
export function framePartAnswers(parts: unknown, first: unknown, second: unknown, pending = false) {
  const answers = [first, second].map(judge => asArray(asObject(judge).frame_parts).map(asObject));
  return asArray(parts).map(asObject).filter(part => text(part.id)).map(part => {
    const location = [text(part.file), typeof part.line === "number" ? part.line : ""].filter(Boolean).join(":");
    const readings = answers.map((rows, i) => {
      const matches = rows.filter(r => r.id === part.id);
      const answer = matches[0];
      const fact = text(answer?.fact).trim();
      const where = text(answer?.where).trim();
      const detail = pending && i === 1 ? "Checking" : !matches.length ? "No answer recorded"
        : matches.length > 1 ? "Multiple answers recorded" : !fact ? "Unreadable answer"
        : /^none\.?$/i.test(fact) ? "No outside evidence" : fact + " · " + (where || "Source missing");
      return "Judge " + (i + 1) + " · " + detail;
    });
    return [[part.id, location].filter(Boolean).join(" · "), ...readings].join("\n");
  });
}

function movement(data: Record<string, unknown>) {
  return Array.isArray(data.nearer) && Array.isArray(data.farther)
    ? data.nearer.length + " nearer · " + data.farther.length + " farther" : "";
}

export function editEvidence(raw: unknown) {
  const report = asObject(raw);
  const edits = asObject(report.edits);
  const rows = asArray(edits.rows).map(asObject).map((e, i) => {
    const location = [text(e.file), asArray(e.lines).join("–")].filter(Boolean).join(" ");
    const name = [location, text(e.text)].filter(Boolean).join(" · ") || "Edit " + (i + 1);
    const moves = movement(e);
    const effect = e.without === "other functions" && e.target
      ? text(e.target) + " on target" + (moves ? "" : " · other functions got worse") : text(e.without, "not measured");
    return name + "\n" + [e.group ? "Without these edits" : "Without this edit", effect, moves].filter(Boolean).join(" · ");
  });
  if (edits.complete === false) rows.push("Some edits were not measured.");
  const forms = asArray(report.forms).map(asObject).flatMap(f => {
    if (!text(f.form)) return [];
    if (f.onlyThisRun === true) return [f.form + " · made in this run, no support"];
    return typeof f.people === "number" ? [f.form + " · " + f.people + " in earlier human code"] : [];
  });
  return [...rows, ...forms].join("\n\n");
}

export function measurementSummary(raw: unknown) {
  const report = asObject(raw);
  const probes = (raw: unknown, noun: string) => {
    const { tried, exact } = asObject(raw);
    return typeof tried === "number" && tried > 0 && Array.isArray(exact)
      ? exact.length + " of " + tried + " " + noun + (tried === 1 ? "" : "s") + " matched" : "";
  };
  return [movement(report), probes(report.alternatives, "alternative edit"), probes(report.relocations, "relocation")]
    .filter(Boolean).join(" · ") || text(report.state);
}

function pretty(raw: string) {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** The reader scopes events and attempts to the selection. Build history spans the whole run. */
export function EngineTrace<M>(h: Html.H<M>, { s, job, href }: Props) {
  const withdrawn = job.status === "withdrawn";
  const build = s.builds.findLast((b) => b.job === job.id);
  const changes = !withdrawn && build && "changes" in build.result ? build.result.changes : [];
  const gained = changes.filter(finished).length;
  const repair = build && "report" in build.result && sharedRepair(build.result);
  const measurement = !withdrawn && build && "report" in build.result ? build.result : undefined;
  const falls = measurement ? approvedFalls(measurement) : [];
  const audit = measurement?.auditProof;
  const facts = measurement ? repairedFacts(measurement) : "";
  const integrated = !build ? (job.integration?.reason ? "Previously refused · " + job.integration.reason : "")
    : "reason" in build.result ? "Not integrated · " + build.result.reason
    : ["Integrated", build.result.codeRight || build.result.codeGain ? partialLabel(build.result) : repair ? repairLabel(changes.filter(nearer).length) : gained ? finishedLabel(gained) : "",
      `${build.result.exact}/${build.result.total} exact`, stamp(build.at)].filter(Boolean).join(" · ");
  const fold = (label: string, body: string) =>
    h.details.key(label).class("min-w-0 text-soft").children(
      h.summary.class("cursor-pointer hover:text-fg").children(label),
      h.pre.class("overflow-auto whitespace-pre-wrap break-words border border-line bg-card p-2").children(body),
    );
  const messages = s.events.filter((e) => e.kind === "message" || e.kind === "system");
  let previous = job.initial;
  let idea = "";
  let count = 0;
  let latestCheck = "";
  let judgeReason = "";
  let pendingParts: unknown;
  const pendingReview = job.verdict === "pending" ? s.events.findLast(e => e.kind === "review-pending")?.seq : undefined;
  const scores = job.initial === null ? [] : [{ seq: 0, at: job.started, value: job.initial }];
  const timeline = s.events.map(({ at, seq, kind, data }) => {
    if (kind === "message" || kind === "system" || kind === "start") return null;
    const raw: unknown = JSON.parse(data);
    const d = asObject(raw);
    const row = (label: string, note = "", tone = "text-fg", detail?: View.Content<M>) =>
      h.li.key(String(seq)).class("flex gap-3 border-t border-line py-1.5").children(
        h.time.class("shrink-0 text-dim").attr("datetime", new Date(at).toISOString()).attr("title", stamp(at)).children(time(at)),
        h.div.class("min-w-0 break-words").children(
          h.strong.class(tone).children(label),
          note ? h.span.class("text-soft").children(" · " + note) : null,
          detail,
        ),
      );
    switch (kind) {
      case "initial": return row("Initial " + pct(d.score));
      case "sandbox-wait": return row("Waiting for box", [d.reason, d.retryMs ? "Retry in " + d.retryMs + " ms" : ""].filter(Boolean).join(" · "), "text-warn");
      case "container": return row("Box ready");
      case "search": return row(d.solved ? (withdrawn ? "Earlier search result · withdrawn" : "Solved by search") : "Search · " + text(d.status),
        [typeof d.score === "number" ? pct(d.score) : "", text(d.reason), typeof d.ms === "number" ? d.ms + " ms" : ""]
          .filter(Boolean).join(" · "), d.solved && !withdrawn ? "text-up" : "text-soft");
      case "import": return job.repairOf ? row("Checking a shared edit from the worker")
        : job.recheckOf ? row("Rechecking changed patch") : row("Imported patch", job.importFile);
      case "import-error": return row("Import failed", text(raw), "text-down");
      case "version": return row("Updated checkout", text(d.commit).slice(0, 12) + " · " + pct(d.score));
      case "integration": {
        const decision = asObject(d.result);
        const label = (s.correction && Number(d.seq) <= s.correction.through ? "Rebuilt #" : "Shared build #") + d.seq;
        if (decision.reason) return row(label + " refused", text(decision.reason), "text-warn");
        if (withdrawn) return row("Earlier build #" + d.seq + " · withdrawn", "", "text-warn");
        return row(label + (decision.auditProof ? " · Audit correction" : decision.codeGain ? " · Better code, not finished" : decision.codeRight ? " · " + codeRightLabel : decision.repair === true ? " · shared repair integrated" : " integrated"),
          decision.exact + "/" + decision.total + " exact", "text-up");
      }
      case "facts": {
        if (d.failed || !d.report) return row("Judge measurements unavailable", text(d.failed), "text-warn");
        const evidence = editEvidence(d.report);
        return row("Judge measurements", measurementSummary(d.report), "text-soft", h.div.children(
          evidence ? fold("Edit effects and earlier examples", evidence) : null,
          fold("Measured facts", pretty(JSON.stringify(d.report))),
        ));
      }
      case "call": {
        const args = asObject(d.args);
        if (d.toolName === "finish") return row("Final check requested", text(args.reason));
        if (!args.idea) return row(text(d.toolName, "Tool call"), "", "text-soft", fold("Arguments", pretty(JSON.stringify(args))));
        idea = text(args.idea);
        return row(idea, args.expect ? "Expected " + text(args.expect) : "");
      }
      case "test": {
        const score = typeof d.score === "number" ? d.score : null;
        const declined = score !== null && previous !== null && score < previous;
        count++;
        if (score !== null) {
          previous = score;
          scores.push({ at, seq: count, value: score });
        }
        const context = idea === d.idea ? "" : [d.idea, d.expect].filter(Boolean).join(" · ");
        idea = text(d.idea);
        return row(`Test ${count} · ${text(d.variant)} · ${score === null ? "Failed" : pct(score)}${declined ? " ↓" : ""}`,
          [context, d.error || d.inside].filter(Boolean).join(" · "),
          score === null || declined ? "text-down" : score === 100 ? "text-up" : "text-fg");
      }
      case "answer":
        return row(text(d.name) + (d.error ? " failed" : ""), typeof d.ms === "number" ? d.ms + " ms" : "",
          d.error ? "text-down" : "text-soft", fold("Tool result", pretty(text(d.text))));
      case "check": {
        latestCheck = `${d.status} · ${pct(d.score_after)}`;
        const falls = compilerDeclines(d.falls);
        return row(`Compiler check · ${d.status} · ${pct(d.score_before)} → ${pct(d.score_after)}`,
          [d.fresh === true && "Rechecked in a fresh checkout", ...asArray(d.reasons)].filter(Boolean).join(" "),
          d.status === "passed" ? "text-up" : "text-down", h.div.children(
            falls.length ? fold("Compiler declines (" + falls.length + ")", falls.join("\n")) : null,
            d.patch ? fold("Diff", text(d.patch)) : null,
          ));
      }
      case "review-pending": {
        pendingParts = d.frameParts;
        const parts = seq === pendingReview ? framePartAnswers(pendingParts, d.first, undefined, true) : [];
        return row("First judge finished", "Waiting for the second judge", "text-soft",
          parts.length ? fold("Stack-only parts (" + parts.length + ")", parts.join("\n\n")) : undefined);
      }
      case "settled": return row(d.decision === "accept" ? "Audit accepted · queued for recheck" : "Audit refused", text(d.reason));
      case "review": {
        const parts = d.first ? framePartAnswers(d.frameParts ?? pendingParts, d.first, d.second) : [];
        pendingParts = undefined;
        if (d.takeout && d.by === "audit") return row(auditLabel, text(d.why), "text-soft");
        if (job.judgeClass && d.class === job.judgeClass) judgeReason = text(d.why);
        if (d.withdrawn && !d.class) return row("Withdrawn · fake", text(d.why, "Judge reason not recorded"), "text-warn");
        return row([d.withdrawn ? "Withdrawn" : d.correction ? "Gate correction" : withdrawn ? "Earlier gate" : "Gate", d.verdict, reviewLabel(d.class, d.by)].filter(Boolean).join(" · "),
          d.first ? "" : [d.why, ...asArray(d.lines), d.hint && "Hint · " + d.hint].filter(Boolean).join(" "),
          d.verdict === "natural" && !withdrawn ? "text-up" : "text-warn", h.div.children(
            d.first ? [d.first, d.second].map((value, i) => {
              const answer = asObject(value);
              return h.div.key(String(i)).class("mt-1 text-soft").children(
                ["Judge " + (i + 1), answer.model, reviewLabel(answer.class, null) || answer.verdict || "No answer recorded",
                  answer.why, ...asArray(answer.lines), answer.hint && "Hint · " + answer.hint].filter(Boolean).join(" · "));
            }) : null,
            parts.length ? fold("Stack-only parts (" + parts.length + ")", parts.join("\n\n")) : null,
            d.patch ? fold("Diff", text(d.patch)) : null,
          ));
      }
      case "retry":
      case "review-retry": return row(kind === "retry" ? "Model gateway retry" : "Review gateway retry",
        "Attempt " + d.attempt + (d.ms ? " · " + d.ms + " ms" : ""), "text-warn");
      case "write-up": return row("Write-up", text(raw));
      case "writer": return row("Write-up by " + text(d.model), "New session with the job record");
      case "write-up-error": return row("Write-up failed", text(raw, data), "text-down");
      case "error": return row("Error", text(raw, data), "text-down");
      case "closed": return withdrawn ? row("Job finished before withdrawal") : row("Finished · " + text(d.status, job.status), job.audit ? "" : job.reason);
      default: return null;
    }
  });
  const check = asObject(asObject(s.result).check);
  const gateReason = withdrawn ? withdrawalReason(job) : heldReason(job) || job.audit?.reason || job.fakeReason || (!job.readings && judgeReason);
  const gateTitle = withdrawn ? "Withdrawn" : job.judgeClass === "trick" || job.readings || job.audit ? "" : "Judge";
  const rows: [string, string][] = [];
  rows.push(["Origin", originLabel(job)]);
  if (job.commit) rows.push(["Checkout", job.commit.slice(0, 12)]);
  if (job.model) rows.push(["Worker model", workerModel(job)]);
  if (job.initial !== null) rows.push(["Initial", pct(job.initial)]);
  if (job.best !== null) rows.push(["Best test", pct(job.best)]);
  if (check.status || latestCheck) rows.push(["Compiler check", check.status ? `${check.status} · ${pct(check.score_after)}` : latestCheck]);
  if (s.repairGains !== undefined) rows.push(["Independent code gains",
    s.repairGains + " at compiler check · template copies count once"]);
  if (audit) rows.push(["Audit correction", audit.before + "% → " + audit.after + "%"]);
  else if (job.verdict) rows.push(["Gate", gateLabel(job) || job.verdict]);
  if (job.final !== null) rows.push(["Saved", pct(job.final)]);
  if (integrated && !withdrawn) rows.push(["Full build", integrated]);
  if (facts) rows.push(["Rechecked", facts]);
  if (falls.length) rows.push(["Approved falls", "#" + build!.seq + " · " + falls.length + " reopened · stack only"]);
  if (job.lastTest) rows.push(["Last test", stamp(job.lastTest)]);
  if (job.lastCall) rows.push(["Last tool", stamp(job.lastCall)]);
  if (job.maxReplies > 1) rows.push(["No tool calls", job.maxReplies + " consecutive replies · " +
    Math.floor(job.gapMs / 60000) + "m " + Math.floor(job.gapMs / 1000 % 60) + "s"]);
  return PanelSection(h, {
    className: "min-w-0 font-mono text-xs",
    children: [
      PanelTitle(h, { children: [stamp(job.started), " · ", Pill(h, { state: job.ended === null ? job.step : job.status })] }),
      job.note ? h.div.class("mb-3 whitespace-pre-wrap wrap-anywhere leading-relaxed text-soft").children(
        h.strong.class("text-fg").children(job.recheckOf ? "Recheck note" : job.importFile ? "Import note" : "Lead note"),
        "\n", job.note,
      ) : null,
      audit && measurement ? h.div.class("mb-3 wrap-anywhere leading-relaxed").children(
        h.strong.class("text-fg").children(auditLabel),
        job.audit?.reason ? " · " + job.audit.reason : null,
        auditFalls(measurement).map((c, i) => h.div.key(String(i)).class("text-soft").children(scoreChange(c))),
      ) : withdrawn || job.judgeClass || job.hint || job.readings || job.audit ? h.div.class("mb-3 wrap-anywhere leading-relaxed").children(
        h.strong.class(withdrawn || heldReason(job) ? "text-warn" : "text-fg").children(
          [gateTitle, gateLabel(job) || job.verdict].filter(Boolean).join(" · ")),
        gateReason ? " · " + gateReason : null,
        judgeAnswers(job).map((answer, i) => h.div.key(String(i)).class("mt-1 text-soft").children(answer)),
        job.audit?.from ? h.a.class("underline").attr("href", href(job.audit.from)).children("Original judge answers") : null,
        job.hint ? h.div.class("text-soft").children("Hint · " + job.hint) : null,
      ) : null,
      job.idea ? h.div.class("mb-3 break-words leading-relaxed text-soft").children(
        h.strong.class("text-fg").children(job.ended === null ? "Current idea · " : "Last idea · "), job.idea,
      ) : null,
      job.tests ? h.div.class("mb-2 flex flex-wrap items-baseline gap-3 text-dim").children(
        h.strong.class("text-fg").children("Test scores · " + job.tests + (job.tests === 1 ? " test" : " tests")),
        job.best !== null ? h.span.children("Best " + pct(job.best)) : null,
        scores.length ? h.span.children("Latest score " + pct(scores.at(-1)?.value)) : null,
      ) : null,
      scores.some(score => score.seq > 0) ? h.div.class("mb-3").children(TestProgressPanel(h, scores)) : null,
      rows.length ? InfoRows(h, { rows }) : null,
      ...falls.map((c, i) => h.div.key("approved-" + i).class("wrap-anywhere text-down")
        .children(c.unit + " · " + c.symbol + " · 100% → " + pct(c.after))),
      changes.length > 1 ? fold("Full-build changes", changes.map(c =>
        c.unit + " · " + c.symbol + " " + pct(c.before) + " → " + pct(c.after) + (c.after < c.before ? " ↓" : "")).join("\n")) : null,
      ...(build && "reason" in build.result ? build.result.declines ?? [] : []).map((c, i) =>
        h.div.key("decline-" + i).class("break-words py-1 text-down")
          .children(c.unit + " · " + c.symbol + " " + pct(c.before) + " → " + pct(c.after))),
      ...s.tries.map((other) => h.a.key(other.id).class("block py-1 text-soft underline hover:text-fg")
        .attr("href", href(other.id)).children((job.repairOf === other.id ? "Worker trace" : other.repairOf === job.id ? "Shared repair attempt"
          : job.recheckOf === other.id ? "Original job" : "Other attempt") +
          ` · ${stamp(other.started)} · ${other.ended === null ? other.step : other.status}`)),
      check.patch ? fold(withdrawn ? "Withdrawn diff" : "Final diff", text(check.patch)) : null,
      h.details.key("messages").class("py-1 text-soft").children(
        h.summary.class("cursor-pointer hover:text-fg").children(`Messages (${messages.length})`),
        messages.map((e) => h.pre.key(String(e.seq)).class("overflow-auto whitespace-pre-wrap break-words border-t border-line py-2")
          .children(time(e.at) + " · " + e.kind + "\n" + pretty(e.data))),
      ),
      PanelTitle(h, { className: "mt-3", children: "Timeline · Local time" }),
      h.ol.class("m-0 list-none p-0").children(timeline),
    ],
  }).key(job.id);
}
