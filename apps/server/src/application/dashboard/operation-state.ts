import { fromPromise, Rejected, runPromise, tryCatch } from "@server/core/shared/run";
import { Effect, Schema } from "effect"

const OperationStepStatus = Schema.Literals(["pending", "running", "done", "failed", "skipped"])
type OperationStepStatus = typeof OperationStepStatus.Type
const OperationStatus = Schema.Literals(["running", "done", "failed"])
type OperationStatus = typeof OperationStatus.Type

const OperationStepRecord = Schema.Struct({
  name: Schema.mutableKey(Schema.String),
  status: Schema.mutableKey(OperationStepStatus),
  startedAt: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  endedAt: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  detail: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
type OperationStepRecord = typeof OperationStepRecord.Type

export const OperationRecord = Schema.Struct({
  name: Schema.mutableKey(Schema.String),
  label: Schema.mutableKey(Schema.String),
  status: Schema.mutableKey(OperationStatus),
  startedAt: Schema.mutableKey(Schema.String),
  endedAt: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  error: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  next: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  steps: Schema.mutableKey(Schema.mutable(Schema.Array(OperationStepRecord)))
})
export type OperationRecord = typeof OperationRecord.Type

export interface OperationStateService {
  beginOperation: (name: string, label: string, stepNames: string[]) => void;
  operationStep: (stepName: string, detail?: string) => void;
  operationStepDetail: (stepName: string, detail: string) => void;
  operationNextHint: (next: string) => void;
  failOperationStep: (stepName: string) => void;
  endOperation: (error?: unknown) => void;
  withOperation: <T>(name: string, label: string, stepNames: string[], fn: () => Promise<T>) => Promise<T>;
  getOperation: () => OperationRecord | null;
  getOperationSnapshot: () => OperationRecord | null;
}

function cloneOperation(operation: OperationRecord | null): OperationRecord | null {
  return operation ? (JSON.parse(JSON.stringify(operation)) as OperationRecord) : null;
}

export function createOperationStateService(): OperationStateService {
  let operation: OperationRecord | null = null;

  function beginOperation(name: string, label: string, stepNames: string[]): void {
    operation = {
      name,
      label,
      status: "running",
      startedAt: new Date().toISOString(),
      steps: stepNames.map((stepName) => ({ name: stepName, status: "pending" as const })),
    };
  }

  function operationStep(stepName: string, detail?: string): void {
    if (!operation || operation.status !== "running") return;
    const now = new Date().toISOString();
    for (const step of operation.steps) {
      if (step.status === "running") {
        step.status = "done";
        step.endedAt = now;
      }
    }
    let step = operation.steps.find((candidate) => candidate.name === stepName);
    if (!step) {
      step = { name: stepName, status: "pending" };
      operation.steps.push(step);
    }
    step.status = "running";
    step.startedAt = now;
    if (detail) step.detail = detail;
  }

  function operationStepDetail(stepName: string, detail: string): void {
    if (!operation) return;
    const step = operation.steps.find((candidate) => candidate.name === stepName);
    if (step) step.detail = detail;
  }

  function operationNextHint(next: string): void {
    if (operation) operation.next = next;
  }

  function failOperationStep(stepName: string): void {
    if (!operation || operation.status !== "running") return;
    const now = new Date().toISOString();
    for (const step of operation.steps) {
      if (step.status === "running") {
        step.status = "done";
        step.endedAt = now;
      }
    }
    const step = operation.steps.find((candidate) => candidate.name === stepName);
    if (step) {
      step.status = "failed";
      step.endedAt = now;
    }
  }

  function endOperation(error?: unknown): void {
    if (!operation || operation.status !== "running") return;
    const now = new Date().toISOString();
    for (const step of operation.steps) {
      if (step.status === "running") {
        step.status = error ? "failed" : "done";
        step.endedAt = now;
      } else if (step.status === "pending") {
        step.status = "skipped";
      }
    }
    operation.status = error ? "failed" : "done";
    operation.endedAt = now;
    if (error) operation.error = error instanceof Error ? error.message : String(error);
  }

  function withOperation<T>(name: string, label: string, stepNames: string[], fn: () => Promise<T>): Promise<T> {
    const owns = !operation || operation.status !== "running";
    if (owns) beginOperation(name, label, stepNames);
    return runPromise(tryCatch(
      fromPromise(fn).pipe(Effect.tap(() => Effect.sync(() => {
        if (owns) endOperation();
      }))),
      (error) => Effect.sync(() => {
        if (owns) endOperation(error);
      }).pipe(Effect.andThen(Effect.fail(new Rejected({ cause: error })))),
    ));
  }

  return {
    beginOperation,
    operationStep,
    operationStepDetail,
    operationNextHint,
    failOperationStep,
    endOperation,
    withOperation,
    getOperation: () => operation,
    getOperationSnapshot: () => cloneOperation(operation),
  };
}

const operationState = createOperationStateService();

const beginOperation = operationState.beginOperation;
const operationStep = operationState.operationStep;
const operationStepDetail = operationState.operationStepDetail;
const operationNextHint = operationState.operationNextHint;
const failOperationStep = operationState.failOperationStep;
const endOperation = operationState.endOperation;
const withOperation = operationState.withOperation;
const getOperation = operationState.getOperation;
const getOperationSnapshot = operationState.getOperationSnapshot;
