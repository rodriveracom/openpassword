# OpenPassword iteration 3

30 December 2026 · Linux x86-64 · unsigned integration candidate

This review updates docs/native-review-2.md. Use the original patch on commit 79c2a1a1d3111d3f88b05e45a276d336c88770c9 or the incremental patch on tree f7cb571fbb80cbe44023c51f5ef0d241e02796fc. Each is independently applicable. The source directory is a third way to obtain the same result. Never apply both patches together.

## 1. The owner can tidy a vault without interrupting agents

I changed my earlier decision to revoke on every edit. That was a simple way to prevent an existing approval from silently following a replacement credential. It also removed working grants on harmless renames. The broker already has both versions inside its write transaction, which makes a more precise comparison possible.

| Operation | Existing personal secret access and standing rules | Pending approval UI |
|---|---|---|
| Title, tags or public fields only | Preserved | Select current version again |
| Re-saving the same primary secret | Preserved | Select current version again |
| Username, primary secret, secret fields or stored category changes | Ended | Select current version again |
| Restore, even to equivalent contents | Ended | Select current version again |
| Add or remove release rules | Existing invalidation remains | Review rule and category changes |

A username is part of a delivered login. Reassigning it could point a valid password at another account, so it remains sensitive. Secret field labels, values and order count. Any restore remains an explicit rollback of material and access must be granted again. The console describes the consequences before save and restore. This change cannot recreate grants removed by f7cb, retract previously delivered credentials or control edits by a downgraded broker.

### Approval list measurements

I ran the same scripts/approval-load.ts against f7cb and this revision. It constructs a temporary vault with one normal item and 9,999 legacy rows with individually sealed values, sends the owner request through Fastify injection and verifies the item count. Timings include response serialization. They exclude network transmission, browser rendering, and the final test-side JSON parse.

| Build | First listing | Median of next five | Range of next five |
|---|---:|---:|---:|
| f7cb | 382.2 ms | 304.5 ms | 293.6–356.9 ms |
| Iteration 3 | 205.5 ms | 28.2 ms | 26.4–46.3 ms |

The warm median improved by about 10.8× in this small local experiment. Whole-vault sorting, serialization, metadata disclosure to the authorized owner and rendering a 10,000-entry picker still need attention. Pagination with tenant-filtered search is the next useful UI change.

### What I changed in the proposed cache

* The side table contains an item ID and a signing-document flag. It never stores the plaintext, an equality digest or an additional master-derived key. New writes populate the flag in the same transaction. Insert, replacement, envelope change and delete triggers invalidate it even for an older SQL writer. Legacy cache misses decrypt once on demand and backfill in one transaction conditional on unchanged ciphertext. Warm listings skip decryption. Configured release rules are read from live tables.
* The cache only informs the display. On all three grant paths the broker opens the selected encrypted value inside the transaction, independently derives its type and checks the owner's expected category and version. The test simulates an old writer using a second SQLite handle, mutates a primary envelope without creating an item_docs row and verifies the repaired projection.
* I rejected MAX(item_docs.rowid) as a freshness certificate. A primary value, username, title or category can change without a document row. An in-place update can preserve rowid. The signing marker belongs to items.envelope. Existing item_versions is contiguous and keyed by (item,version). Its indexed last entry plus one supplies the current version without scanning history. Future pruning or imports that renumber history must explicitly preserve this invariant.
* I declined the proposed HMAC with the vault master. The equality check is local to one authorized transaction. Persisting comparable secret-derived data across items adds exposure and a new invariant for backup, key rotation and rollback. Comparing the relevant old and submitted values avoids that dependency. The primary secret is opened for comparison only when a new value is submitted, subject to existing authorization and category checks.
* Index lookup has B-tree cost. Even a warm full response grows with the number of items. A cold legacy list still decrypts missing values. The signing flag reveals coarse metadata to a reader of the database. It is a rebuildable display index and must never authorize disclosure.

## 2. Adaptive admission

The work-conserving proposal corrected my assumption that batching required a fixed sleep. I implemented a bounded Rust queue in native/src/admission.rs. One worker owns the connection, blocks for the first request and takes only additional requests already waiting. It opens an immediate transaction, checks expiry after acquiring the writer, claims each nonce and performs the conditional debit under a savepoint. Insufficient funds roll back that debit while leaving the proof spent. A replay cannot debit again. Replies wait for successful outer commit. A storage failure fails the group. A full queue reports busy.

The benchmark in native/examples/admission.rs runs 4,096 attempts with 64 outstanding, WAL and synchronous FULL, on the workspace's ext4 virtual block device. It reopens each database and asserts 3,072 distinct claims, 2,048 reservations and zero remaining balance. Rust debug profile, no network, no model calls and no cryptographic verification. This system does not expose the physical backing medium, so SSD and power-loss behavior remain unverified.

| Maximum group | Commits | Total | p95 | p99 |
|---|---:|---:|---:|---:|
| 1 | 4,096 | 1,764 ms | 58.52 ms | 115.17 ms |
| 64 | 125 | 244 ms | 5.99 ms | 8.01 ms |
| 64 | 126 | 219 ms | 4.95 ms | 6.56 ms |
| 1 | 4,096 | 1,816 ms | 64.98 ms | 148.81 ms |

The ratio of mean elapsed times was 7.7×. The example consumes replies in submission order. Its percentiles include waiting behind prior submissions. A separate unit test forces a deferred foreign-key error at commit and verifies the nonce rolls back before a successful retry. Another checks same-group replay, expired input and budget refusal.

**Live admission remains synchronous.** The writer operates on a synthetic reservation schema. It is not a second writer for vault.sqlite. Many signed requests consume a proof without a model charge. The actual broker also enforces limits, pricing, grant status, pauses, settlement and audit ordering. The next step is a single owner of those checks and the write transaction with overload deadlines, cancellation, outcome reconciliation after lost acknowledgements and restart tests on the target disks. Zero intentional delay still involves scheduling and IPC. There is no basis yet for a 10–25× product claim.

## 3. Why I declined the proposed keymaster daemon

I agree that a native authority can precede an HTTP rewrite. The proposed split gives Node permission to create approvals and change the authorization database. The new process would then trust those same rows as evidence of independent owner consent. A compromised writer could replace a grant, enrolled public key or claimed state. Checking the caller's UID only identifies the permitted broker. Verifying a request against a key controlled by that writer does not establish independent owner approval. WAL offers cross-process transactions, not row-level separation between these principals.

There are two additional incompatibilities. The existing format records use through delivered and release_uses and identifies the file hash in the approved purpose. It lacks the proposed claimed_at and artifact_sha256 predicates. Existing clients verify an Ed25519 signature over the original file bytes, while the proposal suggests signing a digest. Signing those different bytes breaks verification. In addition, issue sometimes delivers authorized material. A signature-only response cannot replace that route.

I left the Rust custody primitive isolated and production keys with the existing broker. No UID, file ownership, socket or key migration was performed. The viable smaller cutover is to give the native service private control of trusted enrollment, grant state, freshness and receipts, or independently verify owner-signed capabilities whose enrollment roots Node cannot alter. Bind the challenge to tenant, host and agent identity, item, material version, operation, artifact hash, expiry and unique use. Verify the exact request and file bytes. Commit the claim and receipt before releasing a result. Test forged broker-side records, concurrent claims, restart, revoked hosts, corrupted state, key rotation, backups and lost replies. Node still needs a migration plan for every other route currently opening the same master.

## 4. Socket activation, explicit retries and native mutation

The foreign-descriptor failure occurred before Fastify's listenTextResolver callback. Its address formatter first expands a wildcard via os.networkInterfaces(). Supplying another formatter would still make the blocked call. For inherited descriptors the broker now awaits plugin readiness and uses the same Node server activation and loopback/port validation as the console. A foreign listener closes before the queued caller can reach a route. Normal binds still use Fastify. This application uses the default server and no onListen hooks. Recheck lifecycle behavior if introducing a custom server factory, force-close options or onListen hooks. The inherited branch deliberately skips Fastify's listening logger.

All four held-socket tests passed, including the queued caller, and the drain test passed. The full TypeScript contract harness went from 49/50 to 50/50. The separate Unix host bridge uses a different socket path, and these results do not clear its earlier EPERM failures.

Explicit Idempotency-Key is already forwarded as idempotency_key. The existing http_api_calls ledger persists (grant_id, idem), the canonical request hash, state and outcome metadata. I added a close/reopen regression test with an on-disk SQLite file. A repeated answer returns the same ID without sending upstream again. Another request under that key gets 409. A sending row left by an interrupted process becomes unknown. The new broker makes zero upstream calls in the test. It would be harmful to persist a second copy of API responses to solve a problem already handled by the ledger. Generated proxy keys remain in memory. A program that needs cross-process deduplication must keep its own explicit key.

The differential harness passed 100,000 exact byte round trips and 128 additional mutation pairs. TypeScript writes v1 of a secret field document. Rust opens it and seals a replacement at v2, then restores the archived content under v3 AAD in the same SQLite transaction. TypeScript verifies all three versions and rejects each under the wrong context. This exercises whole secret-field replacement and restore. It does not show that Rust can reserialize arbitrary V8 values, enforce every broker permission or migrate a live vault. The switched native matrix still covers five of 50 cases with 14 runs, four of which transfer persisted state between languages.

## 5. Compiler diagnosis

The requested --listFilesOnly pass completed with 1,298 entries. There were 33 generated package dist declarations. No native source or generated .next route roots appeared in that run. The regular tsconfig now excludes package build outputs from root discovery. TypeScript may still resolve imported declarations. The previous exclusion of native alone could not have explained the failure.

I added app and server diagnostics configs extending the production settings. They check separate root sets with transitive imports. They are not independent composite projects. The UI still consumes some types declared in server files. A forced project-reference rewrite would require a declaration boundary and build order, with no evidence yet that it would fix the dominant instantiations.

| Diagnostic run | Files | Type instantiations | Compiler memory |
|---|---:|---:|---:|
| App | 865 | 242,928 | 371,897 KiB |
| Server | 880 | 567,963 | 480,091 KiB |

The server trace spent about 1.60 s checking models.ts, 1.51 s on activity-feed.ts and 0.90 s on service.ts. The memory statistic is what the compiler reports, not peak process RSS. A 365 MiB old-space limit produced an explicit V8 heap exhaustion on the server graph. A 480 MiB run completed. The combined invocation was killed with 137. A kill alone cannot identify the sender or diagnose an unbounded type recursion. A 500 MiB total process budget leaves very little headroom for the measured server graph plus runtime memory.

The new typecheck:bounded command restarts TypeScript between source groups. It uses the original strictness and loads ambient declarations and transitive imports in each group. This gives a lower-memory diagnostic path, at the cost of more total work. Cross-group global interactions can differ. The full npm run typecheck gate remains intact.

## 6. Gateway investigation

I compared the original ada4863b8536e614ca08b1dd4e5318a39114f4fb source against native/vendor. The earlier sample showed a gap. It did not prove the cause.

* core/src/publish_queue.rs is byte identical. The CLI gateway diff did not reveal a new flush timer. Neither sock.rs adds a TCP_NODELAY toggle. Both HTTP modules set it on a dialed outbound connection. This does not establish the accepted socket's TCP settings. The 50 ms sleep in server.rs handles transient accept errors, not every successful publish.
* The new code does change readiness handling, TLS flushing and coordination between the connection and sequencer. Those are plausible subjects for measurement. A 40 ms assertion in a test is not a production delay. I found no evidence supporting a hard-coded timer change.
* Two attempts with the original heap settings were interrupted by process kills. The first had three completed trials with p95 values of 224, 240 and 224 ms in B A A order. The next completed one B at 121 ms. I then limited Node old space to 160 MiB and semi-space to 4 MiB for every trial and repeated B A A B with the same worker. Each successful trial asserted 3,000 local calls, 3,000 successful consumption rows, 3,000 runs and 6,000 observed events.

| Gateway SHA-256 prefix | Elapsed ms | Requests/min | p95 ms | p99 ms |
|---|---:|---:|---:|---:|
| B af08da6671c7 | 7,769 | 23,168 | 119 | 527 |
| A 2f04dc8a713c | 9,125 | 19,726 | 140 | 564 |
| A 2f04dc8a713c | 8,340 | 21,583 | 141 | 569 |
| B af08da6671c7 | 6,778 | 26,557 | 127 | 411 |

B is P16.2. A is the older gateway. P95 ordering reversed. Sample size, process pressure and heap settings prevent drawing a stable ranking. End-to-end broker request time includes Node scheduling and SQLite. The gateway serves a downstream activity observer, so this benchmark cannot isolate gateway publish latency. I left the transport unchanged. Run randomized, paired trials under fixed CPU and heap settings with per-stage tracing for commit, outbox lag, publish acknowledgement, observer delivery and Node GC. Include a disabled-engine control. Do not promote the candidate based on either table.

## Runner checklist

Use the pinned tools on a clean checkout outside the temporary directory. The local checks used Node 24.24.0 and Rust 1.101.0 on Linux x86-64. No production credentials or deployments were involved.

1. Run make setup, npm run packages, npm run typecheck:bounded, npm run typecheck and npm run test:browser. Capture the monolithic compiler's peak RSS and process exit reason, then run npm test, make verify and make conformance. Keep the original gate.
2. Run cargo test --manifest-path native/Cargo.toml --locked and the vendored workflow suite documented in native/README.md. Run make native-conformance and make envelope-differential. Repeat rollback tests with an actual older binary and an older backup. Test an interrupted cache backfill and a race between a stale console and another broker.
3. Reproduce the list measurement with node --import tsx scripts/approval-load.ts. Exercise multiple owners, slow browsers, long history, passkey challenges across edits, a mislabelled signing document, repeated metadata-only edits and secret-to-public field transitions.
4. Run the Rust admission example using a fresh private directory on a measured SSD. Exercise queue saturation, multiple workspaces, disk full, lock timeout, delayed commits, death before and after commit and duplicate retries. Confirm no provider dispatch is possible on uncertain outcomes.
5. For each matched pair use OPENPASSWORD_BENCH_ENGINE_BIN=/absolute/bin node --max-old-space-size=160 --max-semi-space-size=4 --import tsx scripts/gateway-load.ts with the same worker and different gateway. Repeat at normal heap size, with the paced --minute option, and with the environment variable unset for the control.
6. Run secret-access and bridge suites on a host permitting Unix sockets. Validate upgrade and drain, backup encryption and restore, packaging, signing and rollback independently on Linux x86-64, Linux ARM64 and macOS. Keep production signing off this experimental build.

### Final verification status

Eight default Rust tests passed. Twenty-two targeted TypeScript tests passed across approval binding, item templates, HTTP API calls, proxy retries, socket activation, upgrade drain and engine recovery. After simplifying the final secret field comparison, the six approval and item tests passed again. The application and server diagnostic projects completed separately. The final server pass without tracing reported 363,167 instantiations and 441,292 KiB. The earlier table describes the diagnostic investigation with tracing enabled for the server.

Each of the nine bounded source groups passed individually across runs. Several child processes received SIGKILL during sequential runs, so the aggregate command and the original monolithic gate remain unverified as a single successful run. A killed group fails the command. To investigate one group directly, run node --max-semi-space-size=1 --max-old-space-size=410 scripts/typecheck-bounded.mjs server-a and substitute the group label reported in the output. No strictness flag was relaxed.

Keep this revision in integration. It includes the previous Rust gateway, workflow worker and experimental CLI. The installed CLI and live broker remain TypeScript. The interactive browser, complete test suite, production signing, physical SSD and multi-platform checks above are still outstanding.
