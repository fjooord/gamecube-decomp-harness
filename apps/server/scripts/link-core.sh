#!/bin/sh
# Link the Core packages that the apps import into the root node_modules.
#
# The packages live in the codecaine/core checkout beside this repo
# (../../codecaine/core from the repo root). They resolve each other with
# `workspace:*`, so bun cannot install them here as `file:` dependencies, and a
# `link:` dependency needs a `bun link` registration. Core's own install already
# maps each package name to its member folder in core/node_modules, with every
# dependency the members need. So each link here points at that entry, and Core
# stays the one place that installs and owns these packages.
#
# Runs as the root postinstall. When Core has no install yet, it installs Core
# first from Core's lockfile.
set -eu

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
CORE="$ROOT/../../codecaine/core"
PACKAGES="agent-kernel agent-kernel-db agent-kernel-protocol agent-kernel-viewer-core agent-kernel-viewer-shell agent-kernel-viewer-ui prompt-kit"

if [ ! -f "$CORE/package.json" ]; then
  echo "link-core: no codecaine/core checkout at $CORE. Clone it beside this repo (see README, Install)." >&2
  exit 1
fi
if [ ! -d "$CORE/node_modules/@codecaine-ai" ]; then
  echo "link-core: codecaine/core has no install. Running bun install --frozen-lockfile in $CORE"
  (cd "$CORE" && bun install --frozen-lockfile)
fi

mkdir -p "$ROOT/node_modules/@codecaine-ai"
for name in $PACKAGES; do
  if [ ! -e "$CORE/node_modules/@codecaine-ai/$name/package.json" ]; then
    echo "link-core: codecaine/core does not provide @codecaine-ai/$name. Update the codecaine/core checkout and its members." >&2
    exit 1
  fi
  ln -sfn "../../../../codecaine/core/node_modules/@codecaine-ai/$name" "$ROOT/node_modules/@codecaine-ai/$name"
done

# The frontend renders the Core viewers, which are Effect UI components. It
# takes @effect/ui from Core too, so the app and the viewers share one copy
# (Core installs it from the pinned tarball in its mirror).
if [ ! -e "$CORE/node_modules/@effect/ui/package.json" ]; then
  echo "link-core: codecaine/core does not provide @effect/ui. Run bun run mirror in the Core members, then install Core." >&2
  exit 1
fi
mkdir -p "$ROOT/node_modules/@effect"
ln -sfn "../../../../codecaine/core/node_modules/@effect/ui" "$ROOT/node_modules/@effect/ui"
