# OpenPassword engineering review and runner handoff

30 December 2026 · integration candidate · ac.zeo.openpassword

Base commit 79c2a1a1d3111d3f88b05e45a276d336c88770c9. The reconstructed Git tree matches e0baf88c5ae39e2ab23516103108714658738b4a. The source archive has no Git history. Apply the included patch to a clean checkout of that commit. Do not merge its synthetic base as a branch.

## Decision

Proceed with a Rust engine and client beside the existing TypeScript UI. Keep the TypeScript broker responsible for custody until independent cross-language tests cover its trust decisions. There is already a working boundary between the broker and its children. Replacing the only Go build dependency there exercises real production paths while preserving the existing approval transaction.

The product has three different ways to use one credential. A person can store a value, delegate model spending or grant a specific action. Each additional mode increases the consequences of selecting the wrong item. A successful migration should make these consequences visible before approval and enforce them after every edit, revocation and restart.

## What changed

| Area | Implementation and effect |
| --- | --- |
| Build | Removed engines/go.mod and go.sum, Go prerequisites, downloads and doctor probes. Updated source packaging, dependency-age enforcement, build tests and operator docs. Both child binaries compile from the locked native workspace. |
| Workflow | Replaced the external Ephemeral dependency with the Rust worker backed by Dostoevsky workflow, core and format. Preserved the command path, guardian and line framing. The port covers every operation called by the repo. It does not implement unrelated upstream commands or read the old scheduler database. |
| Gateway | The old script already compiled the Rust gateway at ada4863. This candidate builds the gateway from the embedded snapshot in the supplied P16.2 archive. Treat the source change as an independent dependency upgrade. Run the same load against both revisions before accepting it. |
| Custody | Added native format-1 record checking and AES-256-GCM envelope functions. The native API accepts exact JSON bytes. Extracted the existing TypeScript codec for interoperability tests. The live broker still handles keys. |
| CLI | Added request and status for an existing agent and host bridge. Bounded responses, canonical origins, protocol checks, no redirects, no implicit retry, no secret delivery. A fixed Node-generated vector tests the signature and fingerprint. The installed TypeScript CLI still owns enrollment, injection, signing and receipts. |
| Console | On Approvals, owners can narrow choices by category, distinguish duplicate titles by ID suffix and open the existing item dialog. An explicit choice is required. Changing the selection resets standing permission. Signing documents carry a boolean marker and cannot be chosen until configured. The item drawer can register a broker signer. Signing items show their one-use terms. Creating an item grants nothing. |
| Signing form | Six named fields construct the existing release document. The five Apple values stay inside the sealed document. Extra fields are suppressed. Server-side releaseSigner validation remains authoritative when configuring and using the signer. |
| Contracts | Added category transitions with restart and stale-version rejection, plus a two-language envelope round trip. The native subset is separately named. Unsupported requests fail. |

## Where the proposal needs changes

1. **Go inventory.** No Go source was in the export. Ephemeral was fetched as a module. The gateway was already Rust. A blind replacement of both as Go programs would miss the actual problem, which is reliable migration of active jobs. The supplied archive's outer Cargo workspace contains the timeline writer and reader. Workflow and server code live deeper in the tree. See native/README.md for provenance, manifest changes and local extensions.
2. **Money and audit.** Preserve the authoritative event, usage, reservation and charge rows together. In server/engine-schema.ts, triggers enqueue sequence records in the same transaction. In server/engines.ts, the consumer verifies the batch against committed rows before advancing the cursor and acknowledging it. Moving the only receipt to a second store would introduce a crash window between two commits. Keep the stream rebuildable. Use sketches later for traffic estimates and latency. Never infer a bill, cap or release authorization from an approximation.
3. **Nonce handling.** server/hosts.ts already has a composite primary key and an expiry index. An evicting in-memory cache can forget a still-valid proof under load or after restart. Retain the durable conditional insert. Measure cleanup time and expired rows per request before changing it. A monotonic timer alone cannot validate a timestamp produced by another computer.
4. **Streaming and routing.** Budgeting needs a durable reservation before dispatch, an unambiguous settlement identifier and reconciliation of lost final usage. A transport chunk can contain a partial event or multiple events. Counting chunks or guessing the tokenizer can change what customers pay. Restrict selection to vendors authorized for the exact request. Retrying a stream already accepted by a provider can spend twice. Keep the current routing until cancellation, delayed usage, refunds and duplicate dispatch have differential tests.
5. **Connector policy.** Preserve the exact matched method, authority and path, destination checks at connection time, credential injection after authorization and redirect refusal. A trie can accelerate candidate lookup but cannot by itself preserve the rules for encoded paths, private destinations, approvals, cursor bounds and per-recipient caps. Benchmark lookup separately from provider latency.
6. **Backups and grant bundles.** The timeline seal and a memory snapshot have different schemas and authorization semantics from a grant and a recoverable vault. Existing recovery requires the correct key custody and generation, job receipt and a restore check. Keep the current age workflow. A candidate snapshot needs independent restore tests, tampering tests, an old-reader migration plan and external wrapping-key recovery.
7. **Browser and native bindings.** The small timeline reader does not by itself implement the OpenPassword activity protocol. Do not deliver raw multi-tenant segments to a browser and rely on display filtering. First construct a tenant-authorized projection, measure JSON transfer, parse time and rendering separately, then compare an equivalent binary representation. Keeping the current process harness exercises actual process death and lease recovery. An N-API fixture cannot replace that evidence.
8. **Key hygiene.** Rust can bound some buffers. Copies in cryptographic libraries, JSON, HTTP clients and the existing broker still need review. The native client only requests access. File descriptors for future delivery need inheritance controls, process cleanup, revocation and receipt semantics on both Linux and Darwin. A generic memory MCP server would add tools beyond the caller's approval. No broad MCP interface or automatic credentials in Pomar were enabled.
9. **Typed requests.** The #225 branch is absent. The category picker filters the UI and makes no typed authorization promise. A rollback to an older broker that ignores a request type could silently grant a different category. Before enabling, include the requested and confirmed type in the approval, match it on every rule, recheck the current item at issue and sign time, and refuse an incompatible downgrade. Test reclassification between request and use. Never silently retry without the type.
10. **Cutover.** An installed updater still expects Node, signed manifests and a candidate proof before opening the listener. Keep that updater for a bridge release. Verify rollback before the commit point, preservation of new writes afterwards, exact origin and RP ID, and the inherited socket under load. No version bump, public upload, signature or deployment is part of this package.

## Runner acceptance

Use the commands in native/README.md and a synthetic vault. Keep production files outside this process. Record the commit, OS, CPU, toolchain, lock digest, test counts and hashes of both binaries.

- On Linux x86_64 and arm64, run clean builds with Rust 1.97.0 and Node 24.19.0. Repeat in two paths including spaces. Compare hashes, check static linkage and run dependency-age and license checks. Repeat the native build and user-level tests on Darwin arm64 and x86_64. Do not use emulation as the only timing evidence.
- Run make verify, make conformance, make native-conformance and make acceptance. Run on a host permitting Unix sockets, process control, network-interface enumeration and the real backup tools. Kill each child before publish, after receipt and before acknowledgment. Verify a single visible decision, no duplicate charge, bounded catch-up and no stale lease accepted.
- Run the backup interruption suite. Renew during encryption, kill the worker, replay, collide with an existing destination and restore independently. Confirm an old scheduler file is refused unchanged and a new job resumes only with its original release.
- Compare the Rust client against the actual enrolled Unix bridge. Test valid request and status, changed body, wrong origin, replay, wrong agent, removed host, redirected response, oversize response and cancellation. Inspect output and process arguments for leakage. Keep issue, release and sign on the established client.
- Verify all eleven item categories, duplicate titles, owner versus editor, passkey refusal, signing-key form, wrong key type, copied key material in delivery, rotation, category edit and restore. Race two signing claims for one digest, retry after a lost answer and verify one receipt. Verify personal vault keys stay client-held.
- Exercise all current connectors and model routes under throttling, partial streams, interrupted payment, delayed usage, revoked grants, private destinations, DNS changes and redirects. Compare persisted state and bytes sent upstream across language implementations.
- Measure cold and warm CLI start, approval-to-dispatch latency, first token, p50/p95/p99, throughput, memory, CPU, storage amplification and recovery on identical workloads. Report failure counts alongside latency. There is no measured speedup claim in this candidate.
- Expand the independent Rust driver to every case before authorizing a native broker. Parser cases without a switch exercise the writer only. A matrix row must never be interpreted as proof of a reader that was never opened.

## Evidence from this candidate

Linux x86-64, Node 24.24.0, Rust 1.101.0. These differ from the release pins. All inputs were synthetic. The source digest for the supplied Dostoevsky zip is 2f581d90693449d38fc8640574bc1e45437506d478281693c78575d2f43034e9.

| Check | Result |
| --- | --- |
| Base tree | Exact match to the preservation record |
| Rust workspace default tests | 5 passed including byte binding, refusal before write, Node proof vector, origin handling and durable renewal with expired lease fencing |
| Vendored Dostoevsky workflow unit suite | 17 passed |
| Native conformance | 16 of 16 pair runs passed for 4 cases. Only store.envelope switches processes. |
| TypeScript conformance | 48 of 49 passed including both new cases. The inherited foreign listener test failed when Fastify tried to enumerate interfaces, which the sandbox refused. |
| Broader TypeScript run during development | 831 tests, 791 passed, 34 failed, 6 skipped. Serial execution with --test-force-exit because failed socket setups left open handles. This was not a final clean gate. |
| Failure triage | 29 explicit Unix listen EPERM failures, two host bridge startup failures, two foreign listener failures and one proxy idempotency assertion. The proxy passed both separately and alongside the release-mode engine tests. The intermittent mismatch needs investigation on the gate host. |
| Final focused checks | 7 passing build, doctor, item and signing tests. Both static engines passed the crash-recovery and offline rotation tests. Both backup refusal paths were exercised manually. UI token lint passed. Source export contained the Rust worker, gateway and lockfile. |
| TypeScript | Package builds passed. Full tsc ran out of memory. Targeted TypeScript diagnostics passed for all changed TS and TSX files. No full Next.js build or browser acceptance was completed. |
| Release controls | No installed-host test, vault migration, live SSO, signature, public release, Homebrew change or deployment. No age or Borg restore gate in this environment. |

Both Rust children compiled with the locked release profile and static CRT flag for x86_64-unknown-linux-gnu. The file utility identified both as static PIE. The build used the available compiler directly, bypassing the pinned version check only in this experiment. The release script retains its pin. Binaries are intentionally absent from the source handoff.

The existing scripts/engine-cost.ts harness ran 100 sequential start, poll and finish cycles with local temporary storage. Median was 0.421 ms and p95 was 0.943 ms. Idle process RSS was 2.08 MiB for the worker and 2.55 MiB for the gateway in a five-second sample. The broker under the TypeScript harness was 171.65 MiB. In the crash-recovery test the stream delivered 500 committed audit rows in 1,025.6 ms. These are single-host observations with temporary storage and no old-engine baseline. They do not predict durable disk, provider latency or sustained throughput.

**Release decision.** Keep this branch in integration. The workflow replacement is exercising real broker work. A full Rust broker, keeper and installed client remain outstanding. No claim of feature parity or improved production security follows from these tests.
