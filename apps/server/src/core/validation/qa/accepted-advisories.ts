/**
 * Accepted-advisory evidence resolution for L2 (regression-check) and the
 * epoch QA scan.
 *
 * An `llm_review` advisory warning accepted in enforce mode at L1 is honoured
 * later only when the same physical line, unchanged, still comes from the
 * accepted checkpoint's integration commit in an explicitly selected harness
 * run. Every ambiguous case fails closed: the advisory stays blocking, which
 * is exactly today's behaviour. Errors, deterministic findings, info findings,
 * and tool errors are never touched here.
 */
import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { openStateEffect, type StateStore } from "@server/core/orchestrator-state";
import { advisoryFingerprint, fullFlaggedLineAtRevEffect, isAdvisoryFinding, normalizeAdvisoryPath } from "./advisory-fingerprint.js";
import type { QaScanFinding } from "./scan-diff.js";
import { Effect, Schema } from "effect"
import { fromPromise, fromSync, runPromise, tryCatch } from "@server/core/shared/run";

export const RejectedReason = Schema.Literals(["dirty-file", "unreadable", "no-accepted-record", "not-integrated", "not-from-accepted-integration", "credit-exhausted"])
export type RejectedReason = typeof RejectedReason.Type

export interface AcceptedAdvisoryResolution {
  runId: string;
  headRev: string;
  exempt: Array<{ fingerprint: string; finding: QaScanFinding; checkpointId: string; blame: { commit: string; origLine: number } }>;
  blocking: Array<{ fingerprint: string | null; finding: QaScanFinding; reason: RejectedReason }>;
}

/** `regression-check`'s default `--run-id`; it never selects a harness run. */
export const NO_RUN_SELECTED_RUN_ID = "manual";

const AcceptedRow = Schema.Struct({
  checkpointId: Schema.mutableKey(Schema.String),
  occurrences: Schema.mutableKey(Schema.Number),
  /** `metadata.integrated_rev` of the checkpoint's applied or resolved integration in the same run; null otherwise. */
  integratedRev: Schema.mutableKey(Schema.NullOr(Schema.String))
})
type AcceptedRow = typeof AcceptedRow.Type

/** Runs git in `repoRoot`; a spawn failure reads as a failed command. */
const git = (repoRoot: string, args: string[]): Effect.Effect<{ exitCode: number; stdout: string }> =>
  tryCatch(
    Effect.gen(function* () {
      const proc = yield* fromSync(() => Bun.spawn(["git", "-C", repoRoot, ...args], { stdout: "pipe", stderr: "pipe" }));
      const [stdout, , exitCode] = yield* fromPromise(() => Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]));
      return { exitCode, stdout };
    }),
    () => Effect.succeed({ exitCode: -1, stdout: "" }),
  );

/** `git rev-parse HEAD`, or null when it cannot be resolved. */
export const gitHeadRevEffect = (repoRoot: string): Effect.Effect<string | null> =>
  git(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"]).pipe(Effect.map((result) => {
    const rev = result.stdout.trim();
    return result.exitCode === 0 && rev !== "" ? rev : null;
  }));

export function gitHeadRev(repoRoot: string): Promise<string | null> {
  return runPromise(gitHeadRevEffect(repoRoot));
}

/** No staged, unstaged, or untracked change to `file`; a git failure counts as dirty. */
const fileIsClean = (repoRoot: string, file: string): Effect.Effect<boolean> =>
  git(repoRoot, ["--literal-pathspecs", "status", "--porcelain", "--untracked-files=all", "--", file]).pipe(
    Effect.map((status) => status.exitCode === 0 && status.stdout.trim() === ""),
  );

/**
 * Worktree state captured immediately before a QA scan, so the scanned
 * evidence can be tied to the committed tree even if files change while the
 * scan or resolution runs (review M10 F1).
 */
export interface QaScanGuard {
  /** Wall-clock time taken before the scan started. */
  takenAtMs: number;
  /** Paths with any staged, unstaged, or untracked change before the scan; null when `git status` failed. */
  dirtyPaths: ReadonlySet<string> | null;
}

/**
 * A worktree file written within this margin before the scan, or at any time
 * after it, is treated as touched. It covers coarse kernel timestamp clocks
 * and filesystems that store whole-second times.
 */
const SCAN_TIMESTAMP_MARGIN_MS = 1000;

/** Every path `git status --porcelain -z` reports, both sides of a rename or copy included. */
function porcelainPaths(stdout: string): Set<string> {
  const paths = new Set<string>();
  const entries = stdout.split("\0");
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.length < 4) continue;
    paths.add(normalizeAdvisoryPath(entry.slice(3)));
    if (/[RC]/.test(entry.slice(0, 2)) && index + 1 < entries.length) {
      index += 1;
      paths.add(normalizeAdvisoryPath(entries[index]!));
    }
  }
  return paths;
}

/** Capture the worktree's dirty paths and the time, before running the scan this guards. */
export const captureQaScanGuardEffect = Effect.fn("captureQaScanGuard")(function* (repoRoot: string): Effect.fn.Return<QaScanGuard> {
  const takenAtMs = Date.now();
  const status = yield* git(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  return { takenAtMs, dirtyPaths: status.exitCode === 0 ? porcelainPaths(status.stdout) : null };
});

export function captureQaScanGuard(repoRoot: string): Promise<QaScanGuard> {
  return runPromise(captureQaScanGuardEffect(repoRoot));
}

/** The worktree file has not been written since (or just before) the guarded scan started. */
const untouchedSinceScan = (repoRoot: string, file: string, guard: QaScanGuard): Effect.Effect<boolean> =>
  tryCatch(
    fromPromise(() => lstat(resolve(repoRoot, file))).pipe(Effect.map((stats) => {
      const cutoff = guard.takenAtMs - SCAN_TIMESTAMP_MARGIN_MS;
      return stats.ctimeMs < cutoff && stats.mtimeMs < cutoff;
    })),
    () => Effect.succeed(false),
  );

/**
 * The commit and original line `git blame` attributes line `line` of `file`
 * at `rev` to. The ignore-revs list is cleared so a repo's
 * `blame.ignoreRevsFile` cannot reattribute the line.
 */
const blameLine = Effect.fn("blameLine")(function* (
  repoRoot: string,
  rev: string,
  file: string,
  line: number,
): Effect.fn.Return<{ commit: string; origLine: number } | null> {
  const result = yield* git(repoRoot, [
    "--literal-pathspecs",
    "blame",
    "--porcelain",
    "--ignore-revs-file",
    "",
    "-L",
    `${line},${line}`,
    rev,
    "--",
    file,
  ]);
  if (result.exitCode !== 0) return null;
  const header = /^([0-9a-f]{40}|[0-9a-f]{64}) (\d+) (\d+)(?: \d+)?$/.exec(result.stdout.split("\n", 1)[0] ?? "");
  if (!header?.[1] || Number(header[3]) !== line) return null;
  return { commit: header[1], origLine: Number(header[2]) };
});

/** The run's accepted rows for a fingerprint, or null when the store cannot be read. */
function readAcceptedRows(store: StateStore, runId: string, fingerprint: string): AcceptedRow[] | null {
  try {
    return acceptedRows(store, runId, fingerprint);
  } catch {
    return null;
  }
}

function acceptedRows(store: StateStore, runId: string, fingerprint: string): AcceptedRow[] {
  const rows = store.db
    .query(
      `SELECT a.checkpoint_id AS checkpoint_id, a.occurrences AS occurrences,
         (SELECT CASE WHEN json_valid(o.metadata_json) THEN json_extract(o.metadata_json, '$.integrated_rev') END
            FROM integration_outcomes o
           WHERE o.worker_checkpoint_id = a.checkpoint_id
             AND o.run_id = a.run_id
             AND o.status IN ('applied', 'resolved')) AS integrated_rev
       FROM accepted_advisory a
       WHERE a.run_id = ? AND a.fingerprint = ?
       ORDER BY a.accepted_at, a.checkpoint_id`,
    )
    .all(runId, fingerprint) as Array<{ checkpoint_id: string; occurrences: unknown; integrated_rev: unknown }>;
  return rows.map((row) => ({
    checkpointId: String(row.checkpoint_id),
    occurrences: typeof row.occurrences === "number" && Number.isInteger(row.occurrences) && row.occurrences > 0 ? row.occurrences : 0,
    integratedRev: typeof row.integrated_rev === "string" && row.integrated_rev.trim() !== "" ? row.integrated_rev.trim() : null,
  }));
}

/**
 * Classify every advisory warning of a scan as exempt or blocking (plan §6.10):
 * 0. the file has no uncommitted change now, nor (with `scanGuard`) before the scan (`dirty-file`);
 * 1. its complete flagged line is readable at `headRev` and starts with the excerpt (`unreadable`);
 * 2. an `accepted_advisory` row of `runId` carries its af2 fingerprint (`no-accepted-record`);
 * 3. that row's checkpoint was integrated (`applied`/`resolved`) at some `integrated_rev` R (`not-integrated`);
 * 4. `git blame -L` attributes the line to R itself (`not-from-accepted-integration`);
 * 5. each row exempts at most `occurrences` distinct blamed (commit, line) pairs (`credit-exhausted`).
 * A finding repeated for an already-credited physical line reuses that credit.
 * Immediately before returning, each exempt file is revalidated: still clean,
 * and (with `scanGuard`) not written since the scan started; otherwise its
 * exemptions become `dirty-file`. Callers must still recheck HEAD afterwards.
 * Never throws: a git or store read failure makes the affected advisories blocking.
 * Exempt and blocking entries carry the caller's own finding objects.
 */
export interface ResolveAcceptedAdvisoriesParams {
  store: StateStore;
  runId: string;
  repoRoot: string;
  headRev: string;
  findings: QaScanFinding[];
  /** Captured with `captureQaScanGuard` before the scan that produced `findings`. */
  scanGuard?: QaScanGuard | undefined;
}

export function resolveAcceptedAdvisories(params: ResolveAcceptedAdvisoriesParams): Promise<AcceptedAdvisoryResolution> {
  return runPromise(resolveAcceptedAdvisoriesEffect(params));
}

export const resolveAcceptedAdvisoriesEffect = Effect.fn("resolveAcceptedAdvisories")(function* (
  params: ResolveAcceptedAdvisoriesParams,
): Effect.fn.Return<AcceptedAdvisoryResolution> {
  const { store, runId, repoRoot, headRev, scanGuard } = params;
  const resolution: AcceptedAdvisoryResolution = { runId, headRev, exempt: [], blocking: [] };
  const cleanFiles = new Map<string, boolean>();
  const rowsByFingerprint = new Map<string, AcceptedRow[] | null>();
  const creditedOccurrences = new Map<string, string>();
  const creditUsed = new Map<string, number>();

  for (const finding of params.findings) {
    if (!isAdvisoryFinding(finding) || finding.severity !== "warning") continue;
    const block = (reason: RejectedReason, fingerprint: string | null = null) => resolution.blocking.push({ fingerprint, finding, reason });
    const file = normalizeAdvisoryPath(finding.file);

    if (scanGuard !== undefined && (scanGuard.dirtyPaths === null || scanGuard.dirtyPaths.has(file))) {
      block("dirty-file");
      continue;
    }
    let clean = cleanFiles.get(file);
    if (clean === undefined) {
      clean = yield* fileIsClean(repoRoot, file);
      cleanFiles.set(file, clean);
    }
    if (!clean) {
      block("dirty-file");
      continue;
    }

    const fullLine = yield* tryCatch(fullFlaggedLineAtRevEffect(repoRoot, headRev, file, finding.line, finding.excerpt), () => Effect.succeed(null));
    if (fullLine === null) {
      block("unreadable");
      continue;
    }
    const fingerprint = advisoryFingerprint(finding, fullLine);

    let rows = rowsByFingerprint.get(fingerprint);
    if (rows === undefined) {
      rows = readAcceptedRows(store, runId, fingerprint);
      rowsByFingerprint.set(fingerprint, rows);
    }
    if (rows === null) {
      block("unreadable", fingerprint);
      continue;
    }
    if (rows.length === 0) {
      block("no-accepted-record", fingerprint);
      continue;
    }
    const integrated = rows.filter((row) => row.integratedRev !== null);
    if (integrated.length === 0) {
      block("not-integrated", fingerprint);
      continue;
    }

    const blame = yield* blameLine(repoRoot, headRev, file, finding.line);
    if (blame === null) {
      block("unreadable", fingerprint);
      continue;
    }
    const fromAcceptedIntegration = integrated.filter((row) => row.integratedRev === blame.commit);
    if (fromAcceptedIntegration.length === 0) {
      block("not-from-accepted-integration", fingerprint);
      continue;
    }

    const occurrenceKey = `${fingerprint}\u0000${blame.commit}\u0000${blame.origLine}`;
    let checkpointId = creditedOccurrences.get(occurrenceKey);
    if (checkpointId === undefined) {
      const row = fromAcceptedIntegration.find((candidate) => (creditUsed.get(`${fingerprint}\u0000${candidate.checkpointId}`) ?? 0) < candidate.occurrences);
      if (!row) {
        block("credit-exhausted", fingerprint);
        continue;
      }
      const creditKey = `${fingerprint}\u0000${row.checkpointId}`;
      creditUsed.set(creditKey, (creditUsed.get(creditKey) ?? 0) + 1);
      creditedOccurrences.set(occurrenceKey, row.checkpointId);
      checkpointId = row.checkpointId;
    }
    resolution.exempt.push({ fingerprint, finding, checkpointId, blame });
  }

  // Revalidate right before publishing: the scanned file must still equal the
  // committed line that was fingerprinted and blamed.
  const stillValid = new Map<string, boolean>();
  for (const file of new Set(resolution.exempt.map((entry) => normalizeAdvisoryPath(entry.finding.file)))) {
    const clean = yield* fileIsClean(repoRoot, file);
    stillValid.set(file, clean && (scanGuard === undefined || (yield* untouchedSinceScan(repoRoot, file, scanGuard))));
  }
  const exempt = resolution.exempt;
  resolution.exempt = [];
  for (const entry of exempt) {
    if (stillValid.get(normalizeAdvisoryPath(entry.finding.file))) resolution.exempt.push(entry);
    else resolution.blocking.push({ fingerprint: entry.fingerprint, finding: entry.finding, reason: "dirty-file" });
  }
  return resolution;
});

export const AcceptedAdvisoryStoreSummary = Schema.Struct({
  total: Schema.mutableKey(Schema.Number),
  runIds: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))
})
export type AcceptedAdvisoryStoreSummary = typeof AcceptedAdvisoryStoreSummary.Type

/** Count of `accepted_advisory` rows across every run, with their distinct run ids. */
export function acceptedAdvisoryStoreSummary(store: StateStore): AcceptedAdvisoryStoreSummary {
  const rows = store.db
    .query("SELECT run_id, COUNT(*) AS count FROM accepted_advisory GROUP BY run_id ORDER BY run_id")
    .all() as Array<{ run_id: string; count: number }>;
  return { total: rows.reduce((sum, row) => sum + Number(row.count), 0), runIds: rows.map((row) => String(row.run_id)) };
}

/** The L2 notice printed when accepted advisories exist but no harness run was selected. */
export function noRunSelectedMessage(summary: AcceptedAdvisoryStoreSummary): string {
  return (
    `${summary.total} accepted llm_review advisories exist (runs: ${summary.runIds.join(", ")}). ` +
    "No harness run was selected, so they are not honoured. " +
    "Rerun with RUN_ID=<run> make regression-check (or --run-id <run>)."
  );
}

export interface L2AcceptedAdvisoryOptions {
  acceptedAdvisories?: AcceptedAdvisoryResolution;
  operatorMessage?: string;
}

/**
 * L2 run selection (plan §6.10). Exemptions apply only when `requestedRunId`
 * names a run in the orchestrator store at `stateDir`, opened in verify mode;
 * only that run's records are used and nothing is inferred. With no run
 * selected (`manual`, missing, or unknown) the result carries at most the
 * operator notice, so the gate behaves exactly as today. `headRev` and
 * `scanGuard` are captured before the scan: findings in paths dirty at that
 * point never qualify, exempt files are revalidated after resolution, and if
 * HEAD cannot be resolved or has moved by then, no exemption is returned. A
 * missing store is never created, and an unreadable one leaves today's
 * behaviour (undefined).
 */
export interface L2AcceptedAdvisoryOptionsParams {
  stateDir: string;
  requestedRunId: string | null;
  repoRoot: string;
  headRev: string | null;
  findings: QaScanFinding[];
  /** From `captureQaScanGuard` before the scan; regression-check always passes it. */
  scanGuard?: QaScanGuard | undefined;
  trace?: (message: string) => void;
}

export const l2AcceptedAdvisoryOptionsEffect = Effect.fn("l2AcceptedAdvisoryOptions")(function* (
  params: L2AcceptedAdvisoryOptionsParams,
): Effect.fn.Return<L2AcceptedAdvisoryOptions | undefined> {
  const trace = params.trace ?? (() => {});
  const notConsulted = (error: unknown) => Effect.sync(() => {
    trace(`accepted llm_review advisories were not consulted: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  });
  if (!existsSync(resolve(params.stateDir, "orchestrator.sqlite"))) return undefined;
  const opened = yield* tryCatch(openStateEffect(params.stateDir, { migrate: false }), notConsulted);
  if (opened === undefined) return undefined;
  const store = opened;
  const consult = Effect.gen(function* () {
    const runId = params.requestedRunId !== null && params.requestedRunId !== NO_RUN_SELECTED_RUN_ID ? params.requestedRunId : null;
    const runExists = runId !== null && (yield* fromSync(() => store.db.query("SELECT 1 FROM runs WHERE id = ?").get(runId))) != null;
    if (runId === null || !runExists) {
      const summary = yield* fromSync(() => acceptedAdvisoryStoreSummary(store));
      const notice: L2AcceptedAdvisoryOptions | undefined = summary.total > 0 ? { operatorMessage: noRunSelectedMessage(summary) } : undefined;
      return notice;
    }
    const headRev = params.headRev;
    if (headRev === null) {
      const notice: L2AcceptedAdvisoryOptions = { operatorMessage: `Harness run ${runId} was selected, but HEAD could not be resolved, so accepted llm_review advisories are not honoured.` };
      return notice;
    }
    const resolution = yield* resolveAcceptedAdvisoriesEffect({
      store,
      runId,
      repoRoot: params.repoRoot,
      headRev,
      findings: params.findings,
      scanGuard: params.scanGuard,
    });
    const headAfter = yield* gitHeadRevEffect(params.repoRoot);
    if (headAfter !== headRev) {
      const notice: L2AcceptedAdvisoryOptions = {
        operatorMessage:
          `Harness run ${runId} was selected, but HEAD moved from ${headRev} to ${headAfter ?? "an unresolvable revision"} ` +
          "during the QA scan, so accepted llm_review advisories are not honoured. Rerun regression-check on a quiet tree.",
      };
      return notice;
    }
    const accepted: L2AcceptedAdvisoryOptions = { acceptedAdvisories: resolution };
    return accepted;
  });
  return yield* tryCatch(consult, notConsulted).pipe(Effect.ensuring(Effect.sync(() => store.db.close())));
});

export function l2AcceptedAdvisoryOptions(params: L2AcceptedAdvisoryOptionsParams): Promise<L2AcceptedAdvisoryOptions | undefined> {
  return runPromise(l2AcceptedAdvisoryOptionsEffect(params));
}
