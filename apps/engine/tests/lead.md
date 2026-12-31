# Scripted queue proof

Use the engine's Linux prerequisites and local `gc-engine-test` image.
Run from the repository root in a disposable checkout. Use fresh journal names.
The synthetic report has 300 distinct files and 10 more functions in the first file.

```sh
python3 apps/engine/tests/lead-game.py fixture
podman build --network=none --pull=never -t lead-queue-test fixture
export ENGINE_GAME="$PWD/fixture/game" ENGINE_IMAGE=lead-queue-test
python3 apps/engine/tests/lead-client.py integration control.sqlite
python3 apps/engine/tests/lead-client.py integration concurrent.sqlite 3
bun apps/engine/cli.ts run --db proof.sqlite --workers 64 --fake apps/engine/tests/nothing.json
```

From the client machine, replace the checkout path in the SSH command.

```sh
python3 apps/engine/tests/lead-client.py run ssh -T dev-daddy-01 'cd /path/to/repo && exec bun apps/engine/cli.ts lead --db proof.sqlite'
```

The client waits for the queue to drop to 20 before each refill.
After the last 300-job summary, stop the test engine with Ctrl-C.

For timings, use a private copy of a historical journal with its matching `.builds.sqlite` sidecar.
The fixture needs at least one open job, one closed job and one untried function.
On the host, set `ENGINE_GAME` to the original prepared game.
Run `bun apps/engine/cli.ts index --db copy.sqlite` once to build the same indexes as continuous mode.
Use the SSH command above with `bench` in place of `run` and `copy.sqlite` in place of `proof.sqlite`.
This changes settings and targets on the copy. An old batch job has no queue reservation, so the stop test times a refusal.
