#!/bin/sh
# run.sh GAME OLD_GAME: every proof of gc in the image gc-worker, on copies of two prepared games. The output goes to results.txt.
# GAME is at any revision, OLD_GAME at 103286f4 (see checks.py). STACK_COMPARE is the folder of stack_compare.py from the old harness.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
game=$(realpath "$1") old=$(realpath "$2") image=${IMAGE:-gc-worker}
tools=${STACK_COMPARE:-$HOME/kb-scratch/gamecube-decomp-harness-redesign/state/gctools/tools}
jobs=$(mktemp -d "$(dirname "$game")/proof.XXXXXX")
trap 'rm -rf "$jobs"' EXIT
proof() { # NAME GAME CPUS SCRIPT ARGS...
  name=$1 from=$2 cpus=$3; shift 3
  cp -a --reflink=always "$from" "$jobs/$name"
  podman run --rm --network none --cpus "$cpus" -v "$jobs/$name:/work" -v "$from/build/gc-base:/work/build/gc-base:ro" -v "$here:/proof:ro" -v "$tools:/tools:ro" "$image" \
    python3 -B "/proof/$1" /opt/gc/gc "$2" "$3" > "$jobs/$name.txt" 2>&1 || echo "FAILED: $name" >> "$jobs/$name.txt"
}
proof 1-functions "$game" 6 scores.py functions "" & proof 2-edits "$game" 14 scores.py edits "" &
proof 3-open "$game" 10 open.py /tools "" & proof 4-checks "$old" 4 checks.py "" "" &
proof 4-others "$game" 1 others.py "" "" & wait
# Alone, so that the times mean something.
proof 5-small-1 "$game" 1 speed.py small "" & proof 6-large-1 "$game" 1 speed.py large "" &
proof 7-small-4 "$game" 4 speed.py small "" & proof 8-large-4 "$game" 4 speed.py large "" & wait
{ date -u +"%Y-%m-%d %H:%M UTC, $(podman image inspect "$image" --format '{{.Id}}' | cut -c1-12)"; for f in "$jobs"/*.txt; do echo; echo "== $(basename "$f" .txt | cut -c3-)"; cat "$f"; done; } | tee "${OUT:-$here/results.txt}"
! grep -q '^FAILED\|^BAD' "${OUT:-$here/results.txt}"
