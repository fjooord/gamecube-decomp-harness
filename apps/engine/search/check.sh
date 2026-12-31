#!/bin/sh
# check.sh NEW PATH GC UNIT FUNCTION CORES: runs `gc check` with the file NEW in the place of PATH, and leaves /work alone.
# search starts it in its own mount namespace. There each folder of /work gets a layer in memory that takes the changes, and
# the result lies over /work. The base is a mount of its own, so it cannot be in a layer.
set -eu
twin=$(mktemp -d); mount -t tmpfs tmpfs "$twin"; mkdir "$twin/work" "$twin/new" "$twin/tmp"
layer() {
  mkdir -p "$twin/work/$1" "$twin/new/$1" "$twin/tmp/$1"
  # The folder shows the time of its layer. A newer build/compilers makes ninja build the whole game again.
  touch -r "/work/$1" "$twin/new/$1"
  mount -t overlay overlay -o "lowerdir=/work/$1,upperdir=$twin/new/$1,workdir=$twin/tmp/$1,userxattr" "$twin/work/$1"
}
cd /work
for f in $(ls -A); do
  if [ "$f" != build ] && [ -d "$f" ] && [ ! -L "$f" ]; then layer "$f"; elif [ "$f" != build ]; then cp -a "$f" "$twin/work/"; fi
done
for f in $(ls -A build); do [ "$f" = gc-base ] || layer "build/$f"; done
mkdir "$twin/work/build/gc-base"; mount --bind build/gc-base "$twin/work/build/gc-base"
mount --rbind "$twin/work" /work
cd /work
cat "$1" > "$2"
exec "$3" check --unit "$4" --function "$5" --jobs "$6"
