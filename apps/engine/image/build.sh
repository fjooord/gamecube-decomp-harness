#!/bin/sh
# build.sh: makes the podman image gc-worker on this machine (Linux x86-64).
# MWBLOOD_DIR holds the Blood compilers as GC/<version>/mwblood. RECORDER is the recording GC/1.2.5 for why. IMAGE and STAGE are for development.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
blood=${MWBLOOD_DIR:-$HOME/kb-scratch/gamecube-decomp-harness-redesign/engine/gc/blood}
recorder=${RECORDER:-$HOME/kb-scratch/see-inside-the-compiler/out/mwblood-see}
(cd "$blood" && sha256sum -c --quiet "$here/compilers.sha256")
echo "2bad8ced3fac83b095362cb846c68103e2df30ff84e42ace9b274ae866c2fd8b  $recorder" | sha256sum -c --quiet
context=$(mktemp -d); trap 'rm -rf "$context"' EXIT
mkdir "$context/blood" "$context/gc" "$context/why" "$context/draft"
cp "$here/../gc/"*.blood "$context/gc/"
# why is a second program over the same modules.
for m in project build elf stack score edit test; do cp "$here/../gc/$m.blood" "$context/why/"; done
cp "$here/../why/"*.blood "$context/why/"
install -D -m 755 "$recorder" "$context/recorder/blood/GC/1.2.5/mwblood"
install -m 755 "$here/../draft/draft.py" "$here/../draft/like.py" "$context/draft/"
cp -r "$here/../../../toolpacks/gamecube-decomp/_impl/gamecube/m2c" "$context/draft/m2c"
for v in 1.2.5 1.2.5n; do install -D -m 755 "$blood/GC/$v/mwblood" "$context/blood/GC/$v/mwblood"; done
podman build -t "${IMAGE:-gc-worker}" ${STAGE:+--target "$STAGE"} -f "$here/Containerfile" \
  --build-arg BLOOD_SHA256=48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6 \
  --build-arg FORMAT_URL=https://files.pythonhosted.org/packages/a8/c2/403e7371b1ab0f6175d708ecc93cf18085ea9f903e8fe7d17c43df698f06/clang_format-21.1.8-py2.py3-none-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl \
  --build-arg FORMAT_SHA256=d12b864b596b80810cdd7f97556c485dc09cfe2952503958535f01359e025fbb \
  "$context"
