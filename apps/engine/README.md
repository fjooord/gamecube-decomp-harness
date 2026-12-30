# Worker engine

Run these commands at the repository root on Linux with Bun and rootless Podman.
The engine is a separate process. Its package pins one Pi SDK for both the session and the scripted provider.
It does not start the dashboard or import the server runtime.

## Offline check

Build the `gc-worker` image first. The test image adds a tiny checkout and a deterministic scorer.
The scripted model runs through Pi and never reads a gateway key.

```sh
bun install --frozen-lockfile --ignore-scripts --filter @decomp-orchestrator/engine
podman build --network=none --pull=never -t gc-engine-test apps/engine/tests
bun run --cwd apps/engine check
bun test ./apps/engine/tests
ENGINE_IMAGE=gc-engine-test ENGINE_GAME='' node_modules/.bin/engine run --jobs apps/engine/tests/jobs.json --workers 1 --fake apps/engine/tests/fake.json
ENGINE_DB=fake.sqlite node_modules/.bin/engine status
```

Use `ENGINE_DB=fake.sqlite node_modules/.bin/engine show <job-id>` to read a run.
The script expects two unified diffs named `bad` and `good`, an `idea`, an `expect` statement and a `lesson`.
It checks that the first patch fails, restores the checkout, then tests the second patch and expects it to pass.
Supply patches for the chosen function to use the script with real `gc`. Leave the image and game at their defaults for that run.

## Run workers

The default `gc-worker` image needs a prepared game at `./game` with its base report and sources in `build/gc-base`.
Set `ENGINE_GAME` to the absolute path of another prepared checkout.
Each job mounts it at `/work` with a private Podman overlay. Only the engine can read the host's Codex gateway key.
With the image and game ready, `bun apps/engine/tests/bench.ts` starts 100 containers, runs one command per container, and removes them.

**Omitting `--fake` sends requests to Token Gateway.** The example selects one open function at Sunshine revision `15ffa7ee`.

```sh
node_modules/.bin/engine run --jobs apps/engine/examples/one.json --workers 1
node_modules/.bin/engine status
node_modules/.bin/engine show <job-id>
```

A jobs file is a JSON array in priority order. Each job needs a `symbol` and repository-relative `source`.
Supply `unit` to disambiguate a symbol. The queue locks the file until write-up and cleanup finish.
The oldest job with an unlocked file takes the next free slot. A model outage pauses new starts until retries succeed.

| Setting | Default |
| --- | --- |
| `ENGINE_MODEL` | `gpt-6.3-astra` |
| `ENGINE_THINKING` | `high` |
| `ENGINE_CONTEXT` | 272000 tokens |
| `ENGINE_DB` | `engine.sqlite` for live jobs, `fake.sqlite` for scripted jobs |

Coding ends at an accepted finish, a no-change finish, 75% context or the job's `budget_minutes` (default 30).
Each command has a 120-second limit. Write-up runs in the same Pi session, with compaction and cache warming off.
A passed patch stays in SQLite at `job.result.check.patch`. The engine never merges it.
The database contains complete messages, tool calls and patches. Keep it private.
