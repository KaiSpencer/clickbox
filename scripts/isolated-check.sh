#!/bin/sh
# Run after nub run pack:packages. Only mount the snapshot and SQL directory.
set -eu
if [ "$#" != 2 ] || [ ! -f "$1" ] || [ ! -d "$2" ]; then
  echo 'Usage: sh scripts/isolated-check.sh schema.sql queries/' >&2
  exit 2
fi
schema=$(cd "$(dirname "$1")" && pwd -P)/$(basename "$1")
queries=$(cd "$2" && pwd -P)
cd "$(dirname "$0")/.."
image=$(docker build -q -f scripts/analysis.Dockerfile dist/packages)
exec docker run --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --pids-limit 256 --cpus 2 --memory 2g \
  --tmpfs /tmp:rw,nosuid,nodev,size=512m \
  --mount "type=bind,source=$schema,target=/schema.sql,readonly" \
  --mount "type=bind,source=$queries,target=/queries,readonly" \
  -e CLICKBOX_JOIN_USE_NULLS -e CLICKBOX_SAMPLES "$image"
