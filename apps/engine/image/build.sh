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
mkdir "$context/blood" "$context/gc" "$context/why" "$context/draft" "$context/search"
cp "$here/../gc/"*.blood "$context/gc/"
# why is a second program over the same modules.
for m in project build elf stack score edit test; do cp "$here/../gc/$m.blood" "$context/why/"; done
cp "$here/../why/"*.blood "$context/why/"
# measure is a third one, over the modules of both.
for m in project build elf stack score edit test; do cp "$here/../gc/$m.blood" "$context/search/"; done
for m in code order record registers solve why; do cp "$here/../why/$m.blood" "$context/search/"; done
cp "$here/../search/"*.blood "$here/../search/"*.py "$here/../search/check.sh" "$context/search/"
install -D -m 755 "$recorder" "$context/recorder/blood/GC/1.2.5/mwblood"
install -m 755 "$here/../draft/draft.py" "$context/draft/draft.py"
cp -r "$here/../../../toolpacks/gamecube-decomp/_impl/gamecube/m2c" "$context/draft/m2c"
for v in 1.2.5 1.2.5n; do install -D -m 755 "$blood/GC/$v/mwblood" "$context/blood/GC/$v/mwblood"; done
podman build -t "${IMAGE:-gc-worker}" ${STAGE:+--target "$STAGE"} -f "$here/Containerfile" \
  --build-arg BLOOD_SHA256=48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6 \
  --build-arg FORMAT_URL=https://files.pythonhosted.org/packages/a8/c2/403e7371b1ab0f6175d708ecc93cf18085ea9f903e8fe7d17c43df698f06/clang_format-21.1.8-py2.py3-none-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl \
  --build-arg FORMAT_SHA256=d12b864b596b80810cdd7f97556c485dc09cfe2952503958535f01359e025fbb \
  --build-arg TREE_URL=https://files.pythonhosted.org/packages/55/12/96c6f72fe360092227f4f3a3b3b6d6997618cdf5bffc849f37a2763fdd78/tree_sitter-0.27.0-cp311-cp311-manylinux2014_x86_64.manylinux_2_17_x86_64.manylinux_2_28_x86_64.whl \
  --build-arg TREE_SHA256=5fd60905d44b4aeb4c8e60ebdc60afba0eb5023cfc826b8c0a60ddc40e75225f \
  --build-arg TREE_CPP_URL=https://files.pythonhosted.org/packages/6a/4d/23e390234d2acd351f5563b1079c515d7c1fe13ddb7392cee543be74dda3/tree_sitter_cpp-0.23.4-cp39-abi3-manylinux_2_17_x86_64.manylinux2014_x86_64.whl \
  --build-arg TREE_CPP_SHA256=773d2cafc08bbc0f998687fa33f42f378c1a371cdb582870c4d13abb06092706 \
  "$context"
