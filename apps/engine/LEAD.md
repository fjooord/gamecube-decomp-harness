# Run the engine as lead

Use a prepared checkout on Linux. See [Prepare the game](README.md#prepare-the-game).
A live worker spends model tokens. Start one engine in the repository root on the host.
Use the same journal for the entire run.

```sh
bun apps/engine/launch.ts run --db run.sqlite --workers 64
```

The engine waits when empty. Run it in a persistent terminal.
Restart with the same game and journal. Omit `--workers` on restart to keep the last setting, including zero.
Each worker starts from the latest accepted game. The engine publishes the whole-game report after each integration. Until the first report, `game.at` is null and the prepared baseline applies.

For the lead thread, use this stdio MCP configuration. Replace `/path/to/repo` with the remote checkout.

```json
{
  "command": "ssh",
  "args": ["-T", "dev-daddy-01", "cd /path/to/repo && exec node_modules/.bin/engine lead --db run.sqlite"]
}
```

## Keep workers busy

1. Read `status`. Check `online`, `free`, `waiting`, faults and the last report time.
2. Sample `open_targets` with `{"filter":{"tried":"never","min":90,"sort":"nearest"},"limit":10}`. The queue prefers files with fewer workers.
3. Aim for one waiting target per worker. Add up to `free + workers - waiting` when positive. For example, use `add_targets` with `{"filter":{"tried":"never","min":90},"count":128}`. Broaden the score range if needed.
4. Call `wait` with the latest `cursor`, `low` set to half the worker count, and `minutes` within the client timeout. Recheck status on return. If eligible work runs out, drain with `set_workers` at zero.
5. Inspect faults and stalled jobs with `job`. A retry can pause all new starts. Use `stop_job` only for a specific blocked job. Use `remove_targets` for waiting work.

### When there are fewer files than workers

Read `status.per_file`. It starts at 1. Use `set_workers` with `{"workers":64,"per_file":2}` to allow two workers per file.
Choose 1, 2 or 3. Each function can have only one active job, including imports.
Changing only `workers` keeps the file limit. Both settings survive restart.
Lowering the limit lets active jobs finish. A later patch still has to pass the shared build.
Inspect `lastHour.latestRefused` for conflicts before increasing the limit again.

## Retry only with new evidence

Read `job` and `follow_ups` first. A 100% test can still fail review.
Use `{"filter":{"tried":"nudged"}}` to find clues. Give a new lesson, a clue with its reason, or a better tool.
Never repeat an idea with different wording. Example for `add_targets`:

```json
{"names":[{"unit":"demo","symbol":"update"}],"note":"The review rejected a forced register. The new compiler trace shows a spill before the call. Test a shorter variable lifetime.","budget_minutes":10}
```

Close resolved requests with `follow_ups` and their numeric `done` id.
Report exact functions and matched code today, hourly outcomes and tokens, capacity, queue depth, faults and open requests.
Count game gains only from the whole-game report. `lastHour.scores.search` counts exact matches integrated without a worker conversation.
Only Ford starts pull requests for game changes.
