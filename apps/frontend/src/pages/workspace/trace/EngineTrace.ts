import type { Html } from "@effect/ui/html";
import { formatScore, type Item, type Snapshot } from "../harness/journalSummary";
import { InfoRows, PanelSection, PanelTitle, Pill } from "@/components/primitives";
import { asArray, asObject, text } from "@/lib/format";

type Props = { s: Snapshot; job: Item; href: (id: string) => string };

const pct = (n: unknown) => formatScore(typeof n === "number" ? n : null);
const stamp = (at: number) => new Date(at).toISOString();
const time = (at: number) => stamp(at).slice(11, 23);

function pretty(raw: string) {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** The reader scopes events and attempts to the selection. Build history spans the whole run. */
export function EngineTrace<M>(h: Html.H<M>, { s, job, href }: Props) {
  const build = s.builds.find((b) => b.job === job.id);
  const integrated = !build ? (s.state === "ok" ? "No measurement" : "History " + s.state)
    : "reason" in build.result ? "Not integrated · " + build.result.reason
    : `Integrated · ${build.result.exact}/${build.result.total} exact · ${time(build.at)} UTC`;
  const fold = (label: string, body: string) =>
    h.details.key(label).class("min-w-0 text-soft").children(
      h.summary.class("cursor-pointer hover:text-fg").children(label),
      h.pre.class("overflow-auto whitespace-pre-wrap break-words border border-line bg-card p-2").children(body),
    );
  const messages = s.events.filter((e) => e.kind === "message" || e.kind === "system");
  let previous = job.initial;
  let idea = "";
  let count = 0;
  let latestCheck = "No check recorded";
  const timeline = s.events.map(({ at, seq, kind, data }) => {
    if (kind === "message" || kind === "system" || kind === "start") return null;
    const raw: unknown = JSON.parse(data);
    const d = asObject(raw);
    const row = (label: string, note = "", tone = "text-fg", detail?: ReturnType<typeof fold>) =>
      h.li.key(String(seq)).class("flex gap-3 border-t border-line py-1.5").children(
        h.time.class("shrink-0 text-dim").attr("datetime", stamp(at)).attr("title", stamp(at)).children(time(at)),
        h.div.class("min-w-0 break-words").children(
          h.strong.class(tone).children(label),
          note ? h.span.class("text-soft").children(" · " + note) : null,
          detail,
        ),
      );
    switch (kind) {
      case "initial": return row("Initial " + pct(d.score));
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
        if (score !== null) previous = score;
        const context = idea === d.idea ? "" : [d.idea, d.expect].filter(Boolean).join(" · ");
        idea = text(d.idea);
        return row(`Test ${++count} · ${text(d.variant)} · ${score === null ? "Failed" : pct(score)}${declined ? " ↓" : ""}`,
          [context, d.error || d.inside].filter(Boolean).join(" · "),
          score === null || declined ? "text-down" : score === 100 ? "text-up" : "text-fg");
      }
      case "answer":
        return row(text(d.name) + (d.error ? " failed" : ""), typeof d.ms === "number" ? d.ms + " ms" : "",
          d.error ? "text-down" : "text-soft", fold("Tool result", pretty(text(d.text))));
      case "check":
        latestCheck = `${d.status} · ${pct(d.score_after)}`;
        return row(`Compiler check · ${d.status} · ${pct(d.score_before)} → ${pct(d.score_after)}`,
          asArray(d.reasons).join(" "), d.status === "passed" ? "text-up" : "text-down",
          d.patch ? fold("Diff", text(d.patch)) : undefined);
      case "review":
        return row("Gate · " + d.verdict, [d.why, ...asArray(d.lines)].filter(Boolean).join(" "),
          d.verdict === "natural" ? "text-up" : "text-warn", d.patch ? fold("Diff", text(d.patch)) : undefined);
      case "retry":
      case "review-retry": return row(kind === "retry" ? "Model retry" : "Gate retry", "Attempt " + d.attempt);
      case "write-up": return row("Write-up", text(raw));
      case "error": return row("Error", text(raw, data), "text-down");
      case "closed": return row("Finished · " + job.status, job.reason);
      default: return null;
    }
  });
  const check = asObject(asObject(s.result).check);
  return PanelSection(h, {
    className: "min-w-0 font-mono text-xs",
    children: [
      PanelTitle(h, { children: [stamp(job.started).replace("T", " "), " · ", Pill(h, { state: job.ended === null ? job.step : job.status })] }),
      InfoRows(h, { rows: [
        ["Initial", pct(job.initial)],
        ["Best test", `${pct(job.best)} · ${job.tests} tests`],
        ["Compiler check", check.status ? `${check.status} · ${pct(check.score_after)}` : job.final !== null ? pct(job.final) : latestCheck],
        ["Gate", job.verdict || "No verdict"],
        ["Last test", job.lastTest ? stamp(job.lastTest) : "No tests"],
        ["Last tool", job.lastCall ? stamp(job.lastCall) : "No calls"],
        ["No tool calls", job.maxReplies + " consecutive replies · " + Math.floor(job.gapMs / 60000) + "m " + Math.floor(job.gapMs / 1000 % 60) + "s"],
        ["Measured build", integrated],
        ["Saved", job.final === null ? "No saved gain" : pct(job.final)],
      ] }),
      ...(build && "reason" in build.result ? build.result.declines ?? [] : []).map((c, i) =>
        h.div.key("decline-" + i).class("break-words py-1 text-down")
          .children(c.unit + " · " + c.symbol + " " + pct(c.before) + " → " + pct(c.after))),
      ...s.tries.map((other) => h.a.key(other.id).class("block py-1 text-soft underline hover:text-fg")
        .attr("href", href(other.id)).children(`Other attempt · ${stamp(other.started)} · ${other.ended === null ? other.step : other.status}`)),
      check.patch ? fold("Final diff", text(check.patch)) : null,
      h.details.key("messages").class("py-1 text-soft").children(
        h.summary.class("cursor-pointer hover:text-fg").children(`Messages (${messages.length})`),
        messages.map((e) => h.pre.key(String(e.seq)).class("overflow-auto whitespace-pre-wrap break-words border-t border-line py-2")
          .children(time(e.at) + " · " + e.kind + "\n" + pretty(e.data))),
      ),
      PanelTitle(h, { className: "mt-3", children: "Timeline · UTC" }),
      h.ol.class("m-0 list-none p-0").children(timeline),
    ],
  }).key(job.id);
}
