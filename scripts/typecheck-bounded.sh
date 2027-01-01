#!/bin/sh
# No resident Node coordinator while each compiler is running.
set -eu
parts=$(node scripts/typecheck-bounded.mjs)
test -n "$parts"
status=0
for part in $parts; do
  case "$part" in app|packages) heap=380;; *) heap=410;; esac
  if ! node --max-semi-space-size=1 --max-old-space-size="$heap" scripts/typecheck-bounded.mjs "$part"; then
    echo "Type check failed for $part" >&2
    status=1
  fi
done
exit "$status"
