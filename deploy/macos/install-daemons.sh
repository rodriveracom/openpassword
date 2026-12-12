#!/bin/bash
# macOS: the host bridge and the key-file keeper as system daemons, so they run with no login session and come back
# after a restart. They run as the account whose programs receive keys, from a copy of the client that only root can
# change. One run per computer, as root:
#   sudo bash install-daemons.sh --user ACCOUNT --zeo-root DIR --broker URL --node NODE --client FILE --client-sha256 HEX
# With --print DIR nothing is installed: the two plists are written to DIR for reading.
# With --check-path file|dir PATH nothing is installed: it says whether root or the caller alone can change PATH.
# The computer is connected separately (`openpassword host connect`, or `host fleet`), as ACCOUNT.
set -euo pipefail
umask 022
die() { echo "STOPPED: $*" >&2; exit 1; }
# Nothing is taken from the caller's PATH: this runs as root.
PATH=/usr/bin:/bin:/usr/sbin:/sbin
# Whoever can write a file, or any folder above it, can swap what is run. So the path and every existing folder above it
# is no link, belongs to root, and is writable by nobody else, by its mode or by an access list.
# The path itself, when it exists, is the kind of thing expected there: a file or a folder. A check that cannot be made
# is a refusal.
owners=0
trusted() { # file|dir PATH
  local kind=$1 p=$2 owner open acl found
  [[ "$p" = /* ]] || die "$p is not an absolute path"
  [ ! -L "$p" ] || die "$p is a link"
  if [ -e "$p" ]; then
    case $kind in
      file) [ -f "$p" ] || die "$p is not a regular file" ;;
      dir) [ -d "$p" ] || die "$p is not a folder" ;;
      *) die "unknown kind $kind" ;;
    esac
  fi
  while :; do
    if [ -e "$p" ] || [ -L "$p" ]; then
      [ ! -L "$p" ] || die "$p is a link"
      owner=$(stat -f %u "$p") || die "cannot read the owner of $p"
      [[ " $owners " = *" $owner "* ]] || die "$p is not owned by root"
      open=$(find "$p" -maxdepth 0 -perm +022) || die "cannot read the mode of $p"
      [ -z "$open" ] || die "$p can be changed by others than root"
      acl=$(ls -lde "$p") || die "cannot read the access list of $p"
      found=0
      grep -Eq '^ *[0-9]+: .* allow .*(write|append|add_file|add_subdirectory|delete|chown)' <<<"$acl" || found=$?
      case $found in
        1) ;;
        0) die "$p has an access list that lets others change it" ;;
        *) die "cannot check the access list of $p" ;;
      esac
    fi
    [ "$p" = / ] && break
    p=$(dirname "$p")
    [ ! -e "$p" ] || [ -d "$p" ] || die "$p is not a folder"
  done
}
# What was just written is there, as a file only root can change.
installed() {
  [ -f "$1" ] || die "$1 was not installed"
  trusted file "$1"
}
if [ "${1:-}" = --check-path ]; then
  owners="0 $(id -u)"
  trusted "${2:?--check-path needs file or dir}" "${3:?--check-path needs a path}"
  exit 0
fi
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
# The program itself, with links followed.
node=$(realpath "$node") || die "no such program"
[[ "$node" =~ $plain ]] || die "the program's real path has an unexpected character"
trusted file "$node"
# Where the client and the daemon definitions go, before anything is written there.
trusted dir "$lib"
trusted file "$lib/openpassword-cli.cjs"
for job in bridge keeper; do trusted file "/Library/LaunchDaemons/ac.zeo.openpassword.$job.plist"; done
install -d -m 0755 -o root -g wheel "$lib"
trusted dir "$lib"
tmp=$(mktemp "$lib/.client.XXXXXX")
trap 'rm -f "$tmp"' EXIT
# Checked after the copy, so what was checked is what runs.
cp "$client" "$tmp"
[ "$(shasum -a 256 < "$tmp" | cut -c1-64)" = "$sha" ] || die "the client does not have that digest"
install -m 0644 -o root -g wheel "$tmp" "$lib/openpassword-cli.cjs"
installed "$lib/openpassword-cli.cjs"
sudo -u "$user" mkdir -p -m 0700 "$state"
for job in bridge keeper; do
  target=/Library/LaunchDaemons/ac.zeo.openpassword.$job.plist
  "$job" > "$tmp"
  plutil -lint "$tmp" >/dev/null || die "the $job plist is not valid"
  install -m 0644 -o root -g wheel "$tmp" "$target"
  installed "$target"
  launchctl bootout "system/ac.zeo.openpassword.$job" 2>/dev/null || true
  launchctl bootstrap system "$target" || die "could not load $job"
done
echo "DONE: the bridge and the keeper run as $user, without a login session."
echo "The bridge starts serving once this computer is connected; see $state for their logs."
