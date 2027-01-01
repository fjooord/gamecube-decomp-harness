#!/bin/sh
# prepare-game.sh OUT REVISION ORIG: a built Sunshine at REVISION in OUT, ready to copy for each job. HEAD is the newest one upstream.
# At the end it prints how to start a sandbox on it.
# ORIG is a folder that holds GMSJ01/sys/main.dol and GMSJ01/files/mario.MAP.
# The build runs at /work, as in a sandbox, because build.ninja holds absolute paths. A copy of OUT mounted at /work has nothing to build.
# OUT/build/gc-base is the base that `gc check` compares with: the sources, the objects and the report of REVISION.
# OUT/build/gc-base/people is what people wrote: the sources of REVISION and their index. Later matches of workers never change it.
set -eu
out=$(realpath -m "$1") rev=$2 orig=$3 image=${IMAGE:-gc-worker}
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
  python3 /opt/gc/like.py build
  test -z "$(git status --porcelain)"
'
IMAGE="$image" "$(dirname "$0")/related.sh" "$out"
cat <<END
$out: $(cat "$out/build/gc-base/revision")

A sandbox for one job. JOB is a new folder on the same disk. The base stays read-only, so a worker cannot change what it is compared with.
  cp -a --reflink=always $out JOB
  podman run --network none --cpus 4 --memory 2g -v JOB:/work -v $out/build/gc-base:/work/build/gc-base:ro $image
END
