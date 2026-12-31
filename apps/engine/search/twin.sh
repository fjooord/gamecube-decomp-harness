#!/bin/sh
# twin.sh COMMAND...: runs a command on a second /work, and leaves the first one alone. It needs its own mount namespace:
# unshare --user --map-root-user --mount sh twin.sh COMMAND...
# Each folder of /work gets a layer in memory that takes the changes, and the result lies over /work. The base is a mount of its own,
# so it cannot be in a layer.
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
exec "$@"
