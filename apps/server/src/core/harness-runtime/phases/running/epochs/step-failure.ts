import { Data, Schema } from "effect"

// PhaseProgressEvent stays a TypeScript type: it mixes an index signature with named keys.
export interface PhaseProgressEvent {
  phase: string;
  status: string;
  [key: string]: unknown;
}

export type PhaseProgressEmitter<T extends PhaseProgressEvent = PhaseProgressEvent> = (event: T) => void;

const TERMINAL_PHASE_STATUSES = new Set(["failed", "finished", "propagated", "reverted", "skipped", "warning"]);

/** Tracks the most recently started phase that has not emitted a terminal status. */
export class PhaseTracker<T extends PhaseProgressEvent = PhaseProgressEvent> {
  readonly #activePhases: string[] = [];
  readonly #emitProgress: PhaseProgressEmitter<T>;

  constructor(emitProgress: PhaseProgressEmitter<T>) {
    this.#emitProgress = emitProgress;
  }

  progress(event: T): void {
    this.#emitProgress(event);
    if (event.status === "started") {
      this.#remove(event.phase);
      this.#activePhases.push(event.phase);
    } else if (TERMINAL_PHASE_STATUSES.has(event.status)) {
      this.#remove(event.phase);
    }
  }

  current(): string | null {
    return this.#activePhases.at(-1) ?? null;
  }

  #remove(phase: string): void {
    for (let index = this.#activePhases.length - 1; index >= 0; index -= 1) {
      if (this.#activePhases[index] === phase) this.#activePhases.splice(index, 1);
    }
  }
}

export const BoundaryStepFailureMetadata = Schema.Struct({
  phase: Schema.mutableKey(Schema.String),
  exitCode: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  stdoutTail: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  stderrTail: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  logPaths: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  artifactDir: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type BoundaryStepFailureMetadata = typeof BoundaryStepFailureMetadata.Type

// BoundaryStepErrorLike stays a TypeScript type: it uses the type Error, which has no Schema here.
export interface BoundaryStepErrorLike extends Error, BoundaryStepFailureMetadata {}

/** A boundary step failed; it carries the phase and the command output evidence. */
export class BoundaryStepError extends Data.TaggedError("BoundaryStepError")<{
  readonly message: string;
  readonly phase: string;
  readonly exitCode?: number;
  readonly stdoutTail?: string;
  readonly stderrTail?: string;
  readonly logPaths?: string[];
  readonly artifactDir?: string;
}> {}

function objectValue(error: unknown): Record<string, unknown> | null {
  return error !== null && typeof error === "object" ? error as Record<string, unknown> : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionalStringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined;
}

function compatibleMetadata(error: unknown): Partial<BoundaryStepFailureMetadata> {
  const value = objectValue(error);
  if (!value) return {};
  const phase = optionalString(value.phase);
  const exitCode = optionalNumber(value.exitCode);
  const stdoutTail = optionalString(value.stdoutTail);
  const stderrTail = optionalString(value.stderrTail);
  const logPaths = optionalStringArray(value.logPaths);
  const artifactDir = optionalString(value.artifactDir);
  return {
    ...(phase === undefined ? {} : { phase }),
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(stdoutTail === undefined ? {} : { stdoutTail }),
    ...(stderrTail === undefined ? {} : { stderrTail }),
    ...(logPaths === undefined ? {} : { logPaths }),
    ...(artifactDir === undefined ? {} : { artifactDir }),
  };
}

export function isBoundaryStepError(error: unknown): error is BoundaryStepErrorLike {
  return error instanceof Error && typeof (error as { phase?: unknown }).phase === "string";
}

/** Attaches phase evidence while retaining the exact Error and its command-output metadata. */
export function asBoundaryStepError(
  error: unknown,
  metadata: Pick<BoundaryStepFailureMetadata, "phase"> & Partial<Pick<BoundaryStepFailureMetadata, "artifactDir">>,
): BoundaryStepErrorLike {
  const compatible = compatibleMetadata(error);
  if (error instanceof Error) {
    Object.assign(error, {
      phase: metadata.phase,
      ...(metadata.artifactDir ?? compatible.artifactDir
        ? { artifactDir: metadata.artifactDir ?? compatible.artifactDir }
        : {}),
    });
    return error as BoundaryStepErrorLike;
  }
  const artifactDir = metadata.artifactDir ?? compatible.artifactDir;
  return new BoundaryStepError({
    message: errorMessage(error),
    ...compatible,
    phase: metadata.phase,
    ...(artifactDir === undefined ? {} : { artifactDir }),
  });
}

export const StepFailureCheckpoint = Schema.Struct({
  message: Schema.mutableKey(Schema.String),
  error: Schema.mutableKey(Schema.String),
  exit_code: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  stdout_tail: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  stderr_tail: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  log_paths: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  artifact_dir: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type StepFailureCheckpoint = typeof StepFailureCheckpoint.Type

/** Builds the fixed projection payload for a failed epoch or boundary step. */
export function stepFailureCheckpoint(error: unknown, artifactDir?: string): StepFailureCheckpoint {
  const message = errorMessage(error);
  const metadata = compatibleMetadata(error);
  const resolvedArtifactDir = artifactDir ?? metadata.artifactDir;
  return {
    message: (message.split(/\r?\n/, 1)[0] ?? "").slice(0, 300),
    error: message.slice(0, 8_000),
    ...(metadata.exitCode !== undefined ? { exit_code: metadata.exitCode } : {}),
    ...(metadata.stdoutTail !== undefined ? { stdout_tail: metadata.stdoutTail.slice(-4_000) } : {}),
    ...(metadata.stderrTail !== undefined ? { stderr_tail: metadata.stderrTail.slice(-4_000) } : {}),
    ...(metadata.logPaths !== undefined
      ? { log_paths: metadata.logPaths.slice(0, 20).map((path) => path.slice(0, 1_000)) }
      : {}),
    ...(resolvedArtifactDir !== undefined ? { artifact_dir: resolvedArtifactDir } : {}),
  };
}
