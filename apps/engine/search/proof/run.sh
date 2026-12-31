#!/bin/sh
# run.sh GAME OPEN: runs search on the open functions of OPEN, each with the real check, and prints how many it solved and how long it took.
# GAME is a prepared game. OPEN is a JSON list with `unit` and `symbol`, and `cls` for the lines of the table.
# At the end the game must be as it was. PARALLEL searches run at once, with 4 compiles each. CPUS limits all of them together.
set -eu
here=$(cd "$(dirname "$0")" && pwd); game=$(realpath "$1"); out=$(mktemp -d); trap 'rm -rf "$out"' EXIT
python3 -c 'import json,sys
for i, x in enumerate(json.load(open(sys.argv[1]))): print(i, x["unit"], x["symbol"], x.get("cls", "all"))' "$2" > "$out/list"
echo '/opt/gc/search --unit "$2" --function "$3" --seconds '"${SECONDS_EACH:-24}"' > "/out/$1.json" || true' > "$out/one.sh"
files() { find "$game" -type f -not -path "*/.git/*" -printf '%p %s %T@\n' | sort | sha256sum; }
before=$(files)
podman run --rm --network none ${CPUS:+--cpus "$CPUS"} -v "$game:/work" -v "$game/build/gc-base:/work/build/gc-base:ro" -v "$out:/out" "${IMAGE:-gc-worker}" \
  sh -c "xargs -P ${PARALLEL:-4} -L 1 sh /out/one.sh < /out/list"
python3 "$here/count.py" "$out" "$game"
[ "$before" = "$(files)" ] && echo "the game is as it was" || { echo "THE GAME CHANGED"; exit 1; }
[ -z "${KEEP:-}" ] || cp -r "$out" "$KEEP"
