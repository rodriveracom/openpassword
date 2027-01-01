#!/bin/sh
# Gate maintainer or developer, on the target build host, without sudo.
set -eu
cd "$(dirname "$0")/.."
root=$(pwd)
RUST_VERSION=1.97.0
export RUSTUP_TOOLCHAIN=$RUST_VERSION
command -v cargo >/dev/null || { echo "build-engines: cargo (Rust $RUST_VERSION) is required" >&2; exit 1; }
case "$(rustc --version)" in
  "rustc $RUST_VERSION "*) ;;
  *) echo "build-engines: Rust $RUST_VERSION is required, found $(rustc --version)" >&2; exit 1 ;;
esac
mkdir -p engine-bin
# Two builds of one commit must give the same bytes: fixed target directory, no build paths in the binary.
rust_out=$root/engines/rust-build
rm -rf "$rust_out"
cargo_home=${CARGO_HOME:-$HOME/.cargo}
# Cargo splits RUSTFLAGS at spaces, which a path may hold. The encoded form separates arguments with the unit
# separator instead, and replaces any flags the caller exported.
sep=$(printf '\037')
flags="--remap-path-prefix=$cargo_home=/cargo$sep--remap-path-prefix=$rust_out=/target"
# Static on Linux, so the release does not depend on the C library of the host that built it.
[ "$(uname -s)" != Linux ] || flags="$flags$sep-C${sep}target-feature=+crt-static"
host=$(rustc -vV | sed -n 's/^host: //p')
export CARGO_ENCODED_RUSTFLAGS="$flags$sep--remap-path-prefix=$root=/openpassword"
export CARGO_TARGET_DIR="$rust_out/target"
cargo build --manifest-path native/Cargo.toml --locked --release --target "$host" \
  -p dostoevsky-cli -p ephemeral --bin dostoevsky-gateway --bin ephemeral
for name in dostoevsky-gateway ephemeral; do
  install -m 0755 "$CARGO_TARGET_DIR/$host/release/$name" "engine-bin/$name"
done
rm -rf "$rust_out"
