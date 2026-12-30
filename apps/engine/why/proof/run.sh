#!/bin/sh
# run.sh GAME OPEN: asks why about every open function in one sandbox of the real image, and prints what it said, how fast and how long.
# GAME is a prepared game. OPEN is a JSON list with `unit` and `symbol`. JOBS is how many calls run at once, CPUS a limit for the sandbox.
set -eu
here=$(cd "$(dirname "$0")" && pwd); game=$(realpath "$1"); out=$(mktemp -d); trap 'rm -rf "$out"' EXIT
python3 -c 'import json,sys
for i, x in enumerate(json.load(open(sys.argv[1]))): print(i, x["unit"], x["symbol"])' "$2" > "$out/list"
cat > "$out/one.sh" <<'X'
start=$(date +%s%N)
/opt/gc/gc why --unit "$2" --function "$3" > "/out/$1.json" || true
echo $(( ($(date +%s%N) - start) / 1000000 )) > "/out/$1.ms"
X
podman run --rm --network none ${CPUS:+--cpus "$CPUS"} -v "$game:/work" -v "$out:/out" "${IMAGE:-gc-worker}" sh -c "xargs -P ${JOBS:-6} -L 1 sh /out/one.sh < /out/list"
python3 "$here/count.py" "$out"
[ -z "${KEEP:-}" ] || cp -r "$out" "$KEEP"
