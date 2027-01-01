# OpenPassword follow-up engineering review

30 December 2026 · Linux x86-64 integration candidate · release on hold

This review supersedes the acceptance counts in docs/native-review.md. The bundle includes complete source and two alternative patches. Choose the cumulative patch for commit 79c2a1a1d3111d3f88b05e45a276d336c88770c9 or the incremental patch for source tree 3ea9fedfa8ff541b723f6ab566f7a2a9239e3360. Do not apply both.

## What changed for an owner

The approval picker shows the version. If polling changes the chosen version, effective category or release rule, the owner must select again. The broker checks the workspace, item ID, expected version and effective category inside its write transaction. The same check covers the item drawer's standing grants and release rule configuration. A stale preview returns 409 before a grant is written. Older consoles must refresh. No automatic retry should turn a stale decision into a current one.

The version is one plus the number of archived item versions. A sparse item_docs record can cover several versions. Using its latest revision would miss edits. The broker derives the effective category the same way for display and approval, including existing signing documents and rules. The category label alone cannot establish that a value is a signing key. Counting history costs work proportional to the selected item's history even with an index. Listing still decrypts items to identify legacy signing documents. The proposal's logarithmic bound for the entire operation is too optimistic.

Every successful edit or restore also ends active personal secret grants and removes standing secret rules within the transaction. This includes title-only edits. I chose conservative invalidation because format 1 has no stored approval version. Owners must grant access again. The issue and sign handlers re-read the access after authentication in their transaction. This does not retract material already delivered, revoke independent connection grants or change the issuer of model budgets.

**Why this falls short of #225.** The check binds what an owner reviewed to current state. It cannot prove that an agent asked for a particular type, or stop an authorized owner deliberately selecting another current category. The existing passkey flow handles sensitive requests. These new fields are a concurrency check, not a separate cryptographic attestation. A typed agent contract still needs version negotiation, a stored request type, explicit legacy semantics, comparisons at auto-approval and use, and downgrade tests. Changes retain store format 1 and add two indexes. A downgrade does not restore removed grants, and old brokers can bypass the guard. Upgrade broker and console together. Review existing grants before enabling traffic. Avoid mixed writers.

## Nonces and budget reservations

I agree that a burst of synchronous transactions can create a queue. The old cleanup ran periodically, but could delete the entire backlog on one request. The broker now prepares the claim and expiry statements, rechecks time after verification and deletes at most 64 expired records per authenticated attempt. A full slice makes the next attempt eligible to drain more. SQLite uniqueness remains authoritative across restarts. The signed fixture starts with 150 expired rows, observes 86 after one attempt and rejects the original proof after reopening.

I did not enable a one-millisecond queue or an epoch ring. Host verification is synchronous, can occur inside existing transactions and is also used by operations without a model charge. An in-process set does not remove the durable insert. A precommit cache update would need rollback on failure, coordination across brokers and a defined policy under memory pressure. A duplicate within one batch must never receive a success before the commit. A refused debit can still require the valid proof to stay spent. Waiting in a queue also changes when timestamp validity and revocation must be checked. A fixed delay would penalize an idle broker.

I added scripts/nonce-bench.mjs to isolate the claim and conditional debit. On this temporary memory-backed filesystem, 8,192 attempts in WAL mode with synchronous FULL took 117 and 120 ms individually, versus 36 and 34 ms in groups of 32. Every run reopened with 6,144 distinct claims, 4,096 successful debits and zero balance. Group p99 rose from about 0.058 ms to 0.31–0.50 ms. This measures transaction service time with all work ready. It excludes queue delay, verification, crash durability on disk, concurrent writers and real billing.

Next test a bounded writer queue against actual SSDs with mixed traffic and injected commit errors. Recheck authorization at admission, use conditional debits, isolate individual refusals, resolve promises only after commit and never dispatch on ambiguous commit. Measure p50, p95, p99, starvation, overload refusals and duplicate outcomes across restart before choosing a flush interval. Keep Dostoevsky downstream of the same committed outbox.

## Native custody

I agree with extracting custody early. native/src/custody.rs accepts a wrapped format-1 master and an owned wrapping key. It authenticates the item context, checks the caller-supplied digest against the bytes, parses the nested release document with strict named fields and signs using ring Ed25519. The output is a signature only. A synthetic Node fixture with a public test wrapping key exercises the actual envelope codec and PKCS#8 v1. Rust reproduced Node's signature and rejected a different wrapping key, a plaintext master, another item, changed content and an unexpected field.

**Production still uses TypeScript for custody.** The Rust library has no service endpoint, external key loader or authorization database. A caller able to supply both a digest and bytes can choose both. Exposing it over a pipe would create a signing oracle. An in-process addon would share Node's address space. Zeroizing owned buffers reduces the lifetime of specific copies. It cannot guarantee removal of parser scratch space, library internals, OS copies or crash dumps. Process RSS does not measure key exposure.

Before cutover, give a restricted native identity sole key-file access, port the existing private-file and wrapping-path checks, pin the authenticated caller, verify grant and digest inside the authority, atomically consume one use and persist the receipt before releasing results. Port the delivery allowlist and embedded key-copy checks before allowing any delivery export. Migrate listing, edits, connectors and backup paths that currently use the same master. Test concurrent claims, lost replies, crash after commit, key rotation and restore. Leave the TypeScript UI and existing installation identity intact.

The workflow child's supported inputs are null. Large connector bodies are not routed through that pipe. Backups use their own worker. Serialized commands can still block one another, so instrument queue age and timeouts before multiplexing. The audit burst test inserts through another SQLite connection. Connection-local triggers miss that wake-up and the stream has a 1,000 ms fallback, with the test polling every 20 ms. A roughly one-second result for 500 rows cannot by itself identify IPC saturation or per-event cost.

## Dostoevsky comparison

The old load script could run with engines disabled. Set OPENPASSWORD_BENCH_ENGINE_BIN to an absolute directory with both executables to include them. The script now prints the gateway SHA-256 and p99. I held the Rust workflow worker fixed and changed only the gateway, alternating A B B A. A was built from ada4863b8536e614ca08b1dd4e5318a39114f4fb. B is the vendored P16.2 candidate. Each run drove 3,000 local requests at concurrency 40 with synthetic provider replies, verified 3,000 successful consumption records and runs, and observed 6,000 ordered activity events.

| Gateway SHA-256 prefix | Elapsed ms | Requests/min | p95 ms | p99 ms |
|---|---:|---:|---:|---:|
| A 2f04dc8a713c | 8,400 | 21,429 | 160 | 627 |
| B af08da6671c7 | 8,198 | 21,957 | 209 | 500 |
| B af08da6671c7 | 9,883 | 18,212 | 238 | 573 |
| A 2f04dc8a713c | 8,053 | 22,353 | 158 | 488 |

P16.2 had higher p95 in both runs. Throughput and p99 overlapped. Keep the native workflow and gateway in integration. Repeat with pinned builds, isolated CPU, persistent storage, slow consumers and a real streaming fixture. Do not claim a speedup or infer a causal regression from four runs. Continue using workflows for approvals and backups and the gateway for committed activity. Keep raw vault data out of browser segments, generic memory tools and shared audit logs.

## Conformance and retry behavior

Only switched cases run as pairs. The writer exits, the harness checkpoints the WAL and the reader opens the same database. The new item_docs case reads a version 1 encrypted field at version 2. Two storage cases across four pairings and three parsers across two drivers yield 14 passing runs. Four of those transfer state between languages. Native coverage is five of 50 cases. A clean checkpoint cannot stand in for a killed writer.

The deterministic 100,000-vector corpus compares Node plaintext bytes with Rust decrypt and then Node open after Rust reseal. It caught U+2028 and U+2029 breaking the line reader. Escaping those two characters in transport fixed the failure. The rerun had zero mismatches. The generator exercises integer-like keys, nested data, extreme numbers, control characters, combining characters, emoji and isolated UTF-16 surrogates. This is a Node-driven differential test. It does not use proptest or prove native mutation parity.

I disagree with introducing JCS into format 1. A different key order can change a fingerprint even when both values decrypt correctly. A map preserving insertion order cannot by itself reproduce ECMAScript integer-key enumeration, number formatting and lone surrogates. Authenticated encryption authenticates the bytes that were actually sealed. Re-encoding can break byte-sensitive consumers without causing a tag failure on a freshly sealed object. Keep byte-preserving operations until independent native edit, restore, field and signature tests pass. Version any new canonical format separately.

The proxy could forget a generated key before writeHead or end succeeded. The test also used timing to infer client departure. The proxy now holds a busy slot through the response, skips eviction of active entries and forgets an answered key only on finish. The test orders close, upstream completion and release explicitly. A malformed response header forces writeHead to fail, and the retry must reuse the key. Twenty consecutive runs passed. This establishes a real failure path but cannot prove it was the sole cause of the original intermittent failure. HTTP finish does not prove the client consumed the bytes. Use explicit stable caller keys for retries across process loss or ambiguous delivery.

## Verification and release gates

Linux x86-64 with Node 24.24.0 and Rust 1.101.0. These differ from the release pins. All signing material and broker activity were synthetic. No deployment or release signing was attempted.

| Check | Observed |
|---|---|
| cargo test --manifest-path native/Cargo.toml --locked | Six tests passed in default workspace members, including Node signer interoperability |
| make native-conformance | 14 runs passed, covering five cases |
| make envelope-differential | 100,000 passed, seed 3ea9 |
| make conformance | 49 of 50 passed. The foreign listener fixture encountered uv_interface_addresses in Fastify address logging before it could return listen_socket_foreign. No bypass added. |
| Proxy, approval binding, dogfood, item templates | Eight passed. Includes a real restart, signed synthetic proofs, passkey, stale rule checks, restore, worker crash recovery, backup replay and revocation. |
| Additional secret-access tests across two runs | 3 passed, 29 failed to bind a Unix bridge with EPERM, one skipped due to the temporary checkout path. No claim about assertions past bridge setup. |
| TypeScript | Added native to exclude. Full diagnostics still exited 137. Focused compiler checks passed on the three changed UI files, hosts, secret-access, CLI proxy and proxy test. The service graph exceeded this environment's limit. |
| Gateway comparison | 12,000 synthetic calls across four runs with matching activity counts |

Exit 137 establishes termination, not its cause. Exclusion does not remove transitive imports. No evidence yet isolates a conditional-type expansion. Keep the full project check enabled. On a larger runner capture peak RSS and full diagnostics, compare file counts and instantiations to 3ea9, then collect a compiler trace if necessary. Do not publish until these checks pass.

1. Use the pinned toolchains and a checkout outside the temporary directory with loopback, Unix sockets and network interface enumeration available. Run make setup, npm run packages, npm run typecheck, npx tsc --noEmit --diagnostics, npm test, make conformance, npm run build and npm run test:browser. Re-run the two storage matrices and the corpus. Run the locked workflow suite separately as documented in native/README.md.
2. Exercise two consoles, a passkey challenge spanning an edit, rule changes during polling, same-category secret replacement, metadata-only edits, restore, concurrent sign and issue, and failed transaction rollback. Verify that an ambiguous retry cannot make two upstream calls under one explicit key. Confirm the foreign socket answers nobody and returns the expected error, including under a queued connection.
3. Repeat the nonce benchmark on persistent media. Exercise real crash and recovery with the broker. Measure both gateways with the same worker by running OPENPASSWORD_BENCH_ENGINE_BIN=/absolute/engine-dir node --import tsx scripts/gateway-load.ts and the paced --minute variant. Include sustained overload, reader lag, disk usage and RSS.
4. Run the backup, downgrade, package integrity and native platform checks in docs/native-review.md on Linux x86-64, Linux ARM64 and macOS. Finish legacy backups under the originating version. Keep production credentials and release signing outside this test package.
