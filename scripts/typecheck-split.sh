#!/bin/sh
# Separate heaps for the DTOs, UI, broker and Next host. Verify the graph
# actually loaded by the checker, including paths reached through barrels.
set -eu
tsc=node_modules/typescript/bin/tsc
node "$tsc" -p contracts/console
list=$(mktemp)
trap 'rm -f "$list"' EXIT
for part in app server webhost; do
  echo "Checking $part"
  if ! node "$tsc" -p "tsconfig.$part.json" --listFiles --extendedDiagnostics >"$list"; then
    grep -v '^/' "$list" || cat "$list"
    exit 1
  fi
  grep -E '^(Files|Instantiations|Memory used|Total time):' "$list"
  case "$part" in
    webhost) continue ;;
    app) other=server; forbidden='/node_modules/fastify/' ;;
    server) other=app; forbidden='/node_modules/@types/react/|/node_modules/next/' ;;
  esac
  if grep -F "$PWD/$other/" "$list" || grep -E "$forbidden" "$list"; then
    echo "Implementation boundary crossed in $part" >&2
    exit 1
  fi
  for dto in approval-views bundle; do
    grep -F "$PWD/.typecheck/console/$dto.d.ts" "$list" >/dev/null
  done
done
