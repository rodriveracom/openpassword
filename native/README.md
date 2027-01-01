# OpenPassword native migration

This workspace is an integration candidate for ac.zeo.openpassword. Use synthetic fixtures.
The release broker, updater, keeper and installed CLI remain TypeScript.

## What runs

* The two broker children are Rust. The existing gateway still receives only the sequence number and event class. The worker called `ephemeral` implements the subset of the old line protocol used by OpenPassword. Its executable name is part of the guardian, package and crash-test contract.
* `worker/src/main.rs` translates register, start-once, signal, poll, finish, describe and heartbeat into Dostoevsky workflow operations. Only null workflow inputs are supported. A decision signals step zero of a gate. The broker reads the decision and applies it in its SQLite transaction. EOF, invalid requests and stale leases fail the operation. Broker epochs rebuild from SQLite. Persistent backups reopen their own log.
* The release build compiles just the gateway and worker. The experimental client and conformance driver are separate targets. The native core has format-1 envelope and SQLite record support. No native process opens an installation's vault.
* The client takes a PEM agent key on standard input, computes the host fingerprint, requests a proof through OPENPASSWORD_HOST_SOCKET, signs the exact request, and returns only request ID, state and approval URL. It cannot issue or sign secrets, enroll a machine or start a bridge. Arguments including the purpose are public metadata. Never pass secrets as arguments. Use a private input pipe. The client has no transparent retry or redirect.

## Local checks

Run from the project root with the pinned Rust toolchain, a C compiler, Node 24 and Python 3.

```sh
make setup
cargo test --manifest-path native/Cargo.toml --locked
cargo test --manifest-path native/Cargo.toml --locked -p dostoevsky-workflow
cargo build --manifest-path native/Cargo.toml --locked --bin openpassword
native/target/debug/openpassword --help
make native-conformance
make envelope-differential
make conformance
node --import tsx --test tests/dogfood.test.ts tests/item-templates.test.ts
make acceptance
```

The CLI accepts a canonical origin without a trailing slash. For a synthetic enrolled test host, pipe its test agent's PKCS#8 PEM into
`openpassword request ORIGIN AGENT NAME HOURS PURPOSE` or
`openpassword status ORIGIN REQUEST_ID`. Do not replace the installed CLI.
For cross-language coverage see contracts/v1/README.md.

## Rollout and rollback

Finish all active backup jobs with their originating release before switching in either direction. The historical workflow.sqlite pathname now holds a private directory for new jobs. A legacy file cannot be resumed by the native worker. Never rename, delete or convert that file to get past a refusal. Keep the old release available for those jobs. The vault stays at format 1 with two additional indexes. Refresh the console with the broker. Older brokers do not enforce the preview guard. Do not carry disposable worker epochs across releases. The new renewal transition is specific to these job directories. A stock reader cannot be assumed to understand it.

Do not publish from this checkout until all release gates have run. No change to the console updater, origin, release identity, manifest or signing policy is implied.

## Provenance and maintenance

The supplied P16.2 source archive embeds a Rust snapshot at P15/p11/dostoevsky/rust/crates. Its outer workspace builds a timeline reader and writer. The nested parent manifest was absent. We reconstructed local workspace metadata and use a placeholder version 0.0.0+p16.2 for the vendored packages. This is not an upstream release identifier. Each crate includes its MIT license. No prebuilt binary was imported.

The subset includes format, core, wire, server, workflow and the gateway portion of cli, with their required unit fixtures. The gateway excludes unrelated memory and tool commands. The server uses rustls 0.23.49 in place of 0.23.46. Optional core compression dependencies are omitted and the corresponding features must stay off. The workflow changes live in vendor/workflow/src/store.rs. They add status and a persisted op-renew transition with format 3 and lease validation on apply and replay. The batch read extension also changes vendor/core/src/node.rs (`range`), vendor/core/src/stream.rs and vendor/server/src/clienthttp.rs (the `read-batch` route and its tests), and vendor/cli/src/lib.rs is cut down to the gateway modules. Upstream these changes or reconcile them before syncing, and retain the restart and batch tests. Recheck third-party licenses and publication ages before release.

The experimental custody library verifies synthetic wrapped-key and signing fixtures. It has no service endpoint. See [the follow-up review](../docs/native-review-2.md) for the current boundaries.

## Experimental admission writer

The isolated Rust example creates four synthetic WAL databases in a new, private directory. Use an empty benchmark directory on the volume being measured. Keep these test files away from actual vaults.

```sh
dir=$(mktemp -d)
cargo run --locked --manifest-path native/Cargo.toml --example admission -- "$dir"
```

This example takes preverified, prepriced inputs and uses a minimal accounting schema. The admission conformance fixture uses a real broker-created database and accounting outbox triggers. It has no broker endpoint. The code in src/admission.rs does not authorize an agent, calculate model charges or dispatch network calls. See [iteration 3](../docs/native-review-3.md) for results and limitations.

## Gateway benchmark

Build the gateway and run the client with an absolute path to a trusted local binary.

```sh
cargo build --release --locked --manifest-path native/Cargo.toml -p dostoevsky-cli --bin dostoevsky-gateway
cargo build --release --locked --manifest-path native/Cargo.toml --example gateway_bench
for mode in paced stream; do
  native/target/release/examples/gateway_bench "$PWD/native/target/release/dostoevsky-gateway" 2000 "$mode"
done
```

Each run starts its own loopback gateway and verifies event bytes and offsets. The arrays give p50, p95 and p99 in microseconds. Paced mode waits for delivery before the next publish. Stream mode allows subscriber backlog. Use a quiet runner, reverse the order of builds, and preserve raw output. See [iteration 4](../docs/native-review-4.md) for measurements and the offline capability verifier's trust assumptions.

### Batch comparison and release witness

The gateway and subscriber negotiate `read-batch?format=records1`. The original value-only response remains available for older clients. See [iteration 6](../docs/native-review-6.md) for the wire contract, isolated signing service, enrollment pin and recovery procedure.

The Rust CLI takes `release-witness SCOPE.json CHALLENGE FILE EXPECTED_SHA256 --agent WITNESS_PUBLIC_BASE64URL` and connects to SSH_AUTH_SOCK. Build both client and custody service before running `node scripts/witness-check.mjs`. The separate host request command still takes the agent key on stdin.

For preloaded benchmarks use `drain` or `drain-batch`. Both start their reader after publishing every record. Compare `reader_us_including_warmup` across those two modes, which use zero warmup. For online delivery compare `stream` and `batch`. The poll count includes any response containing at least one measured record. `events_per_poll` counts only measured records in its numerator.
