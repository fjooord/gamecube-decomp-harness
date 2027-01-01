#!/bin/sh
# Build this host-only index on a clean prepared game, never on a worker's checkout.
set -eu
game=$(realpath "$1")
out=${2:-"$game.related.sqlite"}
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d "$(dirname "$out")/.related.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
podman run --rm --network none --cpus 4 --memory 2g -e GIT_OPTIONAL_LOCKS=0 \
  -v "$game:/work:ro" -v "$here/../draft:/lookup:ro" -v "$tmp:/output" \
  "${IMAGE:-gc-worker}" python3 -B /lookup/related.py /output/index.sqlite
mv "$tmp/index.sqlite" "$out"
