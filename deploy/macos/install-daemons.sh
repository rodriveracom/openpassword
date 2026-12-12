#!/bin/bash
# macOS: the host bridge and the key-file keeper as system daemons, so they run with no login session and come back
# after a restart. They run as the account whose programs receive keys, from a copy of the client that only root can
# change. One run per computer, as root:
#   sudo bash install-daemons.sh --user ACCOUNT --zeo-root DIR --broker URL --node NODE --client FILE --client-sha256 HEX
# With --print DIR nothing is installed: the two plists are written to DIR for reading.
# The computer is connected separately (`openpassword host connect`, or `host fleet`), as ACCOUNT.
set -euo pipefail
umask 022
die() { echo "STOPPED: $*" >&2; exit 1; }
user= zeo_root= broker= node= client= sha= print=
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || die "$1 needs a value"
  case $1 in
    --user) user=$2 ;;
    --zeo-root) zeo_root=$2 ;;
    --broker) broker=$2 ;;
    --node) node=$2 ;;
    --client) client=$2 ;;
    --client-sha256) sha=$2 ;;
    --print) print=$2 ;;
    *) die "unknown argument $1" ;;
  esac
  shift 2
done
# Everything written into a plist is checked first: nothing here needs a character that XML would read as markup.
plain='^[A-Za-z0-9._/:-]+$'
for v in "$user" "$zeo_root" "$broker" "$node" "$client"; do [[ "$v" =~ $plain ]] || die "a value is missing or has an unexpected character"; done
[[ "$sha" =~ ^[a-f0-9]{64}$ ]] || die "--client-sha256 is 64 hex digits"
[[ "$zeo_root" = /* && "$node" = /* && "$client" = /* && "$broker" = https://* ]] || die "paths are absolute and the broker is https"
lib=/usr/local/libexec/openpassword-host
state=$zeo_root/state/openpassword-host
sock=$state/bridge.sock
[ "${#sock}" -lt 104 ] || die "the socket path is too long"

plist() { # label, then the client's arguments
  local label=$1 a
  shift
  cat <<HEAD
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>UserName</key><string>$user</string>
<key>ProgramArguments</key><array>
  <string>$node</string>
  <string>$lib/openpassword-cli.cjs</string>
HEAD
  for a in "$@"; do echo "  <string>$a</string>"; done
  cat <<ENVIRONMENT
</array>
<key>EnvironmentVariables</key><dict>
  <key>ZEO_ROOT</key><string>$zeo_root</string>
  <key>OPENPASSWORD_BROKER</key><string>$broker</string>
  <key>OPENPASSWORD_HOST_SOCKET</key><string>$sock</string>
  <key>OPENPASSWORD_HOST_HOME</key><string>$state</string>
</dict>
<key>RunAtLoad</key><true/>
<key>Umask</key><integer>63</integer>
<key>StandardErrorPath</key><string>$state/$label.log</string>
ENVIRONMENT
}
bridge() { plist ac.zeo.openpassword.bridge host serve; echo '<key>KeepAlive</key><true/>'; echo '</dict></plist>'; }
# The keeper ends when there is nothing to watch, so it is started again each minute rather than held running.
keeper() { plist ac.zeo.openpassword.keeper secret keeper; echo '<key>StartInterval</key><integer>60</integer>'; echo '</dict></plist>'; }

if [ -n "$print" ]; then
  bridge > "$print/ac.zeo.openpassword.bridge.plist"
  keeper > "$print/ac.zeo.openpassword.keeper.plist"
  exit 0
fi

[ "$(uname -s)" = Darwin ] || die "this is for macOS"
[ "$(id -u)" = 0 ] || die "run with sudo"
id "$user" >/dev/null 2>&1 || die "no account $user"
# A daemon that runs another account's program would hand that account's keys to whoever can change it.
# The file itself, with links followed, and every folder above it: whoever can write a folder can swap what is in it.
node=$(realpath "$node") || die "no such program"
[[ "$node" =~ $plain ]] || die "the program's real path has an unexpected character"
p=$node
while :; do
  [ "$(stat -f %u "$p")" = 0 ] || die "$p is not owned by root"
  [ -z "$(find "$p" -maxdepth 0 -perm +022)" ] || die "$p can be changed by others than root"
  [ "$p" = / ] && break
  p=$(dirname "$p")
done
install -d -m 0755 -o root -g wheel "$lib"
tmp=$(mktemp "$lib/.client.XXXXXX")
trap 'rm -f "$tmp"' EXIT
# Checked after the copy, so what was checked is what runs.
cp "$client" "$tmp"
[ "$(shasum -a 256 < "$tmp" | cut -c1-64)" = "$sha" ] || die "the client does not have that digest"
install -m 0644 -o root -g wheel "$tmp" "$lib/openpassword-cli.cjs"
sudo -u "$user" mkdir -p -m 0700 "$state"
for job in bridge keeper; do
  target=/Library/LaunchDaemons/ac.zeo.openpassword.$job.plist
  "$job" > "$tmp"
  plutil -lint "$tmp" >/dev/null || die "the $job plist is not valid"
  install -m 0644 -o root -g wheel "$tmp" "$target"
  launchctl bootout "system/ac.zeo.openpassword.$job" 2>/dev/null || true
  launchctl bootstrap system "$target" || die "could not load $job"
done
echo "DONE: the bridge and the keeper run as $user, without a login session."
echo "The bridge starts serving once this computer is connected; see $state for their logs."
