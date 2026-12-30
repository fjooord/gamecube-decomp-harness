#!/bin/sh
set -eu
cd "$(dirname "$0")"
core=$(cd "${CORE_ROOT:-../../../../../codecaine/core}" && pwd)
test -f "$core/node_modules/@effect/ui/package.json" && test -f "$core/design-system/dist/css/tokens.css" || {
  echo "Set CORE_ROOT to an installed Core checkout with built design tokens." >&2
  exit 1
}
mkdir -p node_modules/@effect node_modules/@codecaine-ai
ln -sfn "$core/node_modules/@effect/ui" node_modules/@effect/ui
ln -sfn "$core/design-system" node_modules/@codecaine-ai/design-system
tsc --noEmit -p .
bun build app.ts app.css --outdir dist --minify
cp index.html dist/
