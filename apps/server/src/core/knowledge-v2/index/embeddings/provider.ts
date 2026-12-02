import { existsSync, readFileSync } from "node:fs";
import { resolveLocalEnvPath } from "../../../config/orchestrator.js";

import { packageRoot } from "../../../knowledge/paths.js";
import { fromPromise, fromSync, type Rejected, runPromise, runSync } from "@server/core/shared/run";
import { Config, Data, Effect, Option } from "effect";

export interface EmbeddingProvider {
  readonly model: string;
  embed(texts: readonly string[]): Promise<Float32Array[]>;
}

// OpenAiEmbeddingProviderOptions stays a TypeScript type: it uses `typeof fetch`, which has no exact Schema.
export interface OpenAiEmbeddingProviderOptions {
  model?: string;
  apiKey?: string;
  endpoint?: string;
  maxBatchSize?: number;
  maxConcurrentRequests?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_MODEL = "text-embedding-3-small";
const DEFAULT_ENDPOINT = "https://api.openai.com/v1/embeddings";

/** An embedding request or its options failed. */
export class EmbeddingProviderError extends Data.TaggedError("EmbeddingProviderError")<{ readonly message: string }> {}

/** An embedding provider option is out of range. */
export class EmbeddingOptionError extends Data.TaggedError("EmbeddingOptionError")<{ readonly message: string }> {}

const providerError = (message: string) => new EmbeddingProviderError({ message });

/** OPENAI_API_KEY from the environment, else from `config/local.env`. A blank value counts as unset. */
export const resolveOpenAiApiKeyEffect: Effect.Effect<string | undefined, Config.ConfigError | Rejected> = Effect.gen(function* () {
  const environmentKey = Option.getOrUndefined(yield* Config.option(Config.String("OPENAI_API_KEY")))?.trim();
  if (environmentKey) return environmentKey;

  const localEnvPath = resolveLocalEnvPath(packageRoot());
  if (!existsSync(localEnvPath)) return undefined;

  const contents = yield* fromSync(() => readFileSync(localEnvPath, "utf8"));
  for (const line of contents.split(/\r?\n/u)) {
    const match = line.match(/^\s*(?:export\s+)?OPENAI_API_KEY\s*=\s*(.*?)\s*$/u);
    if (!match) continue;

    let value = match[1] ?? "";
    if (
      value.length >= 2
      && ((value.startsWith('"') && value.endsWith('"'))
        || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    value = value.trim();
    return value || undefined;
  }
  return undefined;
});

export function resolveOpenAiApiKey(): string | undefined {
  return runSync(resolveOpenAiApiKeyEffect);
}

export function createOpenAiEmbeddingProvider(
  options: OpenAiEmbeddingProviderOptions = {},
): EmbeddingProvider {
  return runSync(createOpenAiEmbeddingProviderEffect(options));
}

export const createOpenAiEmbeddingProviderEffect = (
  options: OpenAiEmbeddingProviderOptions = {},
): Effect.Effect<EmbeddingProvider, EmbeddingOptionError> => Effect.gen(function* () {
  const model = options.model ?? DEFAULT_MODEL;
  const endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
  const maxBatchSize = yield* positiveInteger(options.maxBatchSize ?? 64, "maxBatchSize");
  const maxConcurrentRequests = yield* positiveInteger(
    options.maxConcurrentRequests ?? 8,
    "maxConcurrentRequests",
  );
  const maxRetries = yield* nonNegativeInteger(options.maxRetries ?? 5, "maxRetries");
  const fetchImpl = options.fetchImpl ?? fetch;

  const requestBatch = (batch: readonly string[], key: string): Effect.Effect<Float32Array[], EmbeddingProviderError | Rejected> => {
    const attempt = (count: number): Effect.Effect<Float32Array[], EmbeddingProviderError | Rejected> => Effect.gen(function* () {
      const response = yield* fromPromise(() => fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model, input: batch, encoding_format: "float" }),
      }));

      if (response.ok) {
        const payload = (yield* fromPromise(() => response.json())) as {
          data?: Array<{ embedding?: number[] }>;
        };
        if (!Array.isArray(payload.data)) {
          return yield* providerError("OpenAI embeddings response did not contain a data array");
        }
        const vectors: Float32Array[] = [];
        for (const entry of payload.data) {
          if (!Array.isArray(entry.embedding)) {
            return yield* providerError("OpenAI embeddings response contained an invalid embedding");
          }
          vectors.push(new Float32Array(entry.embedding));
        }
        return vectors;
      }

      const bodySnippet = (yield* fromPromise(() => response.text())).slice(0, 500).split(key).join("[REDACTED]");
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || count >= maxRetries) {
        return yield* providerError(
          `OpenAI embeddings request failed with status ${response.status}: ${bodySnippet}`,
        );
      }
      yield* Effect.sleep(retryDelayMs(count));
      return yield* attempt(count + 1);
    });
    return attempt(0);
  };

  const embedEffect = (texts: readonly string[]): Effect.Effect<Float32Array[], EmbeddingProviderError | Config.ConfigError | Rejected> =>
    Effect.gen(function* () {
      if (texts.length === 0) return [];

      const apiKey = options.apiKey === undefined
        ? yield* resolveOpenAiApiKeyEffect
        : options.apiKey.trim() || undefined;
      if (!apiKey) return yield* providerError("OPENAI_API_KEY not configured");
      const configuredApiKey = apiKey;

      const batches: Array<{ start: number; texts: readonly string[] }> = [];
      for (let start = 0; start < texts.length; start += maxBatchSize) {
        batches.push({ start, texts: texts.slice(start, start + maxBatchSize) });
      }

      const output = new Array<Float32Array>(texts.length);
      // Up to maxConcurrentRequests batches in flight, taken in order, as the worker pool did.
      yield* Effect.forEach(batches, (batch) => Effect.gen(function* () {
        const vectors = yield* requestBatch(batch.texts, configuredApiKey);
        if (vectors.length !== batch.texts.length) {
          return yield* providerError(
            `OpenAI embeddings response count mismatch: expected ${batch.texts.length}, received ${vectors.length}`,
          );
        }
        vectors.forEach((vector, index) => {
          output[batch.start + index] = vector;
        });
      }), { concurrency: Math.min(maxConcurrentRequests, batches.length), discard: true });
      return output;
    });

  return {
    model,
    embed: (texts: readonly string[]): Promise<Float32Array[]> => runPromise(embedEffect(texts)),
  };
});

export function createFakeEmbeddingProvider(
  dim = 32,
  model = "fake-embedding",
): EmbeddingProvider {
  runSync(positiveInteger(dim, "dim"));
  const encoder = new TextEncoder();

  return {
    model,
    embed: (texts: readonly string[]): Promise<Float32Array[]> =>
      Promise.resolve(texts.map((text) => fakeVector(encoder.encode(text), dim))),
  };
}

function fakeVector(bytes: Uint8Array, dim: number): Float32Array {
  const vector = new Float32Array(dim);
  let normSquared = 0;
  for (let dimension = 0; dimension < dim; dimension += 1) {
    let hash = (0x811c9dc5 ^ Math.imul(dimension + 1, 0x9e3779b1)) >>> 0;
    for (const byte of bytes) {
      hash ^= byte;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    hash ^= hash >>> 16;
    hash = Math.imul(hash, 0x85ebca6b) >>> 0;
    hash ^= hash >>> 13;
    const value = hash / 0x7fffffff - 1;
    vector[dimension] = value;
    normSquared += value * value;
  }

  if (normSquared === 0) {
    vector[0] = 1;
    return vector;
  }
  const inverseNorm = 1 / Math.sqrt(normSquared);
  for (let index = 0; index < vector.length; index += 1) {
    vector[index] = vector[index]! * inverseNorm;
  }
  return vector;
}

function retryDelayMs(attempt: number): number {
  const base = Math.min(8_000, 500 * 2 ** attempt);
  return base * (0.75 + Math.random() * 0.5);
}

const positiveInteger = (value: number, name: string): Effect.Effect<number, EmbeddingOptionError> =>
  !Number.isInteger(value) || value <= 0
    ? Effect.fail(new EmbeddingOptionError({ message: `${name} must be a positive integer` }))
    : Effect.succeed(value);

const nonNegativeInteger = (value: number, name: string): Effect.Effect<number, EmbeddingOptionError> =>
  !Number.isInteger(value) || value < 0
    ? Effect.fail(new EmbeddingOptionError({ message: `${name} must be a non-negative integer` }))
    : Effect.succeed(value);
