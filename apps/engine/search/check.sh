#!/bin/sh
# check.sh NEW PATH GC UNIT FUNCTION CORES: runs `gc check` with the file NEW in the place of PATH, and leaves /work alone. twin.sh starts it.
set -eu
cat "$1" > "$2"
exec "$3" check --unit "$4" --function "$5" --jobs "$6"
