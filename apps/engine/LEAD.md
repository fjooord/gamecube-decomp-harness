# Run the engine as lead

Use a prepared checkout on Linux. See [Prepare the game](README.md#prepare-the-game).
A live worker spends model tokens. Start one engine in the repository root on the host.
Use the same journal for the entire run.

```sh
ENGINE_GAME="$PWD/game" ENGINE_MODEL=claude-opus-5-6 ENGINE_THINKING=medium bun apps/engine/launch.ts run --db run.sqlite --workers 100
```

The fleet launcher uses private Daytona workers by default. It loads the sandbox SDK from the fleet skill
and the credential from envsync on the host. Do not export a key or put it on the command line.
The host runs the model CLIs and needs the usual Token Gateway access.
Use the prepared checkout that matches the pinned private image. A later revision needs the builder's update bundle.
Changing `ENGINE_IMAGE` alone only changes the local Podman image.

Set `ENGINE_SANDBOX=podman` for local workers. They get one CPU, 512 MiB of RAM and 64 tasks each.
The whole-game collector still uses its own larger local container.

Daytona has 100 slots. A `sandbox-wait` event records delays before the coding budget starts.
After 60 seconds of inactivity Daytona can stop a box. The next tool call starts it again.
The engine deletes the box before write-up and sweeps this journal's run at startup and shutdown.
The provider deletes a box after 40 minutes from its last start. Allow another two minutes for collection.

Inspect the inventory with `~/.claude/skills/toolbox-cloud-sandbox/scripts/sandboxes list`.
For manual recovery, stop the engine first. Preview only its boxes from the journal directory.

```sh
run=$(sqlite3 -readonly run.sqlite 'SELECT run FROM sandbox_run WHERE id=1')
test -n "$run" && ~/.claude/skills/toolbox-cloud-sandbox/scripts/sandboxes sweep --label owner=gc-engine-worker --label run="$run"
```

Append `--yes` to the sweep after checking the labels. List again to confirm deletion.

The engine waits when empty. Run it in a persistent terminal.
Restart with the same game and journal. Omit `--workers` on restart to keep the last setting, including zero.
On this branch, start `node_modules/.bin/engine measure --db run.sqlite --follow` after the first job starts.
It supplies new whole-game reports. Until the first report, `game.at` is null and the prepared baseline applies.

For the lead thread, use this stdio MCP configuration. Replace `/path/to/repo` with the remote checkout.

```json
{
  "command": "ssh",
  "args": ["-T", "dev-daddy-01", "cd /path/to/repo && exec node_modules/.bin/engine lead --db run.sqlite"]
}
```

## Keep workers busy

1. Read `status`. Check `online`, `free`, `waiting`, faults and the last report time.
2. Sample `open_targets` with `{"filter":{"tried":"never","min":90,"sort":"nearest"},"limit":10}`. Spread jobs across files. One file can use only one worker.
3. Aim for one waiting target per worker. Add up to `free + workers - waiting` when positive. For example, use `add_targets` with `{"filter":{"tried":"never","min":90},"count":128}`. Broaden the score range if needed.
4. Call `wait` with the latest `cursor`, `low` set to half the worker count, and `minutes` within the client timeout. Recheck status on return. If eligible work runs out, drain with `set_workers` at zero.
5. Inspect faults and stalled jobs with `job`. A retry can pause all new starts. Use `stop_job` only for a specific blocked job. Use `remove_targets` for waiting work.

## Retry only with new evidence

Read `job` and `follow_ups` first. A 100% test can still fail review.
Use `{"filter":{"tried":"nudged"}}` to find clues. Give a new lesson, a clue with its reason, or a better tool.
Never repeat an idea with different wording. Example for `add_targets`:

```json
{"names":[{"unit":"demo","symbol":"update"}],"note":"The review rejected a forced register. The new compiler trace shows a spill before the call. Test a shorter variable lifetime.","budget_minutes":10}
```

Close resolved requests with `follow_ups` and their numeric `done` id.
Report exact functions and matched code today, hourly outcomes and tokens, capacity, queue depth, faults and open requests.
Count game gains only from the whole-game report. Only Ford starts pull requests for game changes.
