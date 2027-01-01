#!/bin/sh
# make doctor: says whether this machine has what the project needs. It installs and writes nothing, reads no
# project data or environment file, and reaches no network. Exit 0 when every required tool is present and new
# enough, 1 otherwise. Missing optional tools are notes.
bad=0
case $0 in
*/*) root=${0%/*}/.. ;;
*) root=.. ;;
esac

ok() { printf 'ok       %s\n' "$1"; }
missing() { printf 'MISSING  %s\n' "$1"; bad=1; }
note() { printf 'note     %s\n' "$1"; }
have() { command -v "$1" >/dev/null 2>&1; }

if have node; then
	version=$(node --version 2>/dev/null)
	number=${version#v}
	major=${number%%.*}
	case $major in
	'' | *[!0-9]*) missing "node: could not read its version" ;;
	*)
		if [ "$major" -ge 24 ]; then ok "node $number"; else missing "node $number is older than 24"; fi
		;;
	esac
else
	missing "node 24 or later"
fi

for tool in npm make; do
	if have "$tool"; then ok "$tool"; else missing "$tool"; fi
done

# The Rust version of the gateway, read from the script that builds it.
rust=''
if [ -r "$root/scripts/build-engines.sh" ]; then
	while IFS='=' read -r key value; do
		if [ "$key" = RUST_VERSION ]; then rust=$value; fi
	done <"$root/scripts/build-engines.sh"
fi
if [ -n "$rust" ]; then
	found=''
	if have cargo; then found=$(cd / && RUSTUP_TOOLCHAIN=$rust rustc --version 2>/dev/null); fi
	case $found in
	"rustc $rust "*) ok "rust $rust" ;;
	*) missing "rust $rust (needed by make setup)" ;;
	esac
fi

optional() {
	if have "$1"; then ok "$1"; else note "$1 not found: $2"; fi
}
optional ffmpeg "the media helpers need it"
optional ffprobe "the media helpers need it"
optional borg "needed for borg backups and make backup-test"
optional age "needed for backups encrypted to your own key"
optional python3 "needed by make conformance"

exit "$bad"
