import { Data, Effect } from "effect";
import { runSync } from "@server/core/shared/run";
import type { JobKind, JobKindDescriptor } from "./types.js";

export type { JobKindDescriptor } from "./types.js";

/** A job kind was registered twice, or looked up before it was registered. */
export class JobKindRegistryError extends Data.TaggedError("JobKindRegistryError")<{ readonly message: string }> {}

const registry = new Map<JobKind, JobKindDescriptor>();

export const registerJobKindEffect = (descriptor: JobKindDescriptor): Effect.Effect<void, JobKindRegistryError> =>
  registry.has(descriptor.kind)
    ? Effect.fail(new JobKindRegistryError({ message: `Job kind already registered: ${descriptor.kind}` }))
    : Effect.sync(() => { registry.set(descriptor.kind, descriptor); });

export function registerJobKind(descriptor: JobKindDescriptor): void {
  runSync(registerJobKindEffect(descriptor));
}

export const getJobKindDescriptorEffect = (kind: JobKind): Effect.Effect<JobKindDescriptor, JobKindRegistryError> => {
  const descriptor = registry.get(kind);
  return descriptor
    ? Effect.succeed(descriptor)
    : Effect.fail(new JobKindRegistryError({ message: `Job kind is not registered: ${kind}` }));
};

export function getJobKindDescriptor(kind: JobKind): JobKindDescriptor {
  return runSync(getJobKindDescriptorEffect(kind));
}

export function listJobKindDescriptors(): JobKindDescriptor[] {
  return [...registry.values()];
}

export function resetJobKindRegistry(): void {
  registry.clear();
}
