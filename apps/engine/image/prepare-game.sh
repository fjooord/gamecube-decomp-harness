#!/bin/sh
# prepare-game.sh OUT REVISION ORIG: a built Sunshine at REVISION in OUT, ready to copy for each job.
# ORIG is a folder that holds GMSJ01/sys/main.dol and GMSJ01/files/mario.MAP.
# The build runs at /work, as in a sandbox, because build.ninja holds absolute paths. A copy of OUT mounted at /work has nothing to build.
# OUT/build/gc-base is the base that `gc check` compares with: the sources, the objects and the report of REVISION.
set -eu
out=$1 rev=$2 orig=$3 image=${IMAGE:-gc-worker}
[ ! -e "$out" ] || { echo "$out exists" >&2; exit 1; }
git clone -q https://github.com/doldecomp/sms.git "$out"
git -C "$out" checkout -q --detach "$rev"
# A copy has other inode numbers. Without this, git takes every file of a copy for changed, `git checkout -- .` writes them all again,
# and ninja then builds everything and downloads its tools.
git -C "$out" config core.checkStat minimal
git -C "$out" config core.trustctime false
cp -r "$orig/GMSJ01/." "$out/orig/GMSJ01/"
podman run --rm -v "$out:/work" "$image" sh -euc '
  python3 configure.py
  # MWCC gives its files whole seconds as time, so the header it compiles first can look older than the tools. A second build settles that.
  ninja
  ninja
  test "$(ninja -n)" = "[1/1] PROGRESS" || { echo "the build does not settle" >&2; ninja -n -d explain | head -5 >&2; exit 1; }
  base=build/gc-base
  mkdir -p $base/build/GMSJ01
  cp -a src libs include objdiff.json $base/
  cp -a build/GMSJ01/src $base/build/GMSJ01/
  cp -a build/GMSJ01/report.json $base/
  git rev-parse HEAD > $base/revision
  test -z "$(git status --porcelain)"
'
echo "$out: $(cat "$out/build/gc-base/revision")"
