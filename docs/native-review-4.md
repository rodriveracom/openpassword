# OpenPassword engineering review, iteration 4

This candidate builds on tree fc669532defcb6be399d82157de95c7cd3aa7743. The approval API and console changes run in the existing broker. The Rust custody verifier and admission writer are experiments. Neither receives production requests. The TypeScript broker remains responsible for the vault and policy. The existing Rust client, gateway and worker remain in place. There are no tracked Go sources or Go modules to port.

## 1. Move the release decision into Rust

I agree that a narrow release signer can precede a full broker port. I implemented the decision and consumption path in native/src/capability.rs. It accepts one trusted binding and a separate SQLite connection. No caller-supplied approval row from vault.sqlite participates. The trusted caller must supply the owner root, role keys, item version, ciphertext and origin. The experiment does not enforce deployment isolation.

The proposed deterministic concatenation has two problems. A repeated authorization could produce the same challenge, and variable-length fields lack unambiguous boundaries. I chose SHA-256 for the capability commitment, with an explicit operation domain, length-prefixed fields, a fresh 32-byte random nonce and 90-second expiry. The challenge commits to the workspace, item ID, version, envelope digest, RP ID, origin, credential and all three public keys, plus the artifact digest. This also resolves the proposal's conflicting digest choices. The release signature covers the original file bytes. Existing Ed25519 consumers can verify the file directly.

The verifier checks the exact configured HTTPS origin, RP hash, credential ID, assertion type, user presence and verification flags, backup flag consistency, and ES256 signature over authenticator data and the hash of the original client JSON. It rejects cross-origin and extended assertions. Its narrow profile accepts exactly 37 bytes of authenticator data. The counter must increase unless both old and new counts are zero. The host and agent sign separate role-specific messages over the same challenge. This requires new client support. Passing through the existing agent proof would leave the new ceremony's nonce and scope unbound.

An immediate transaction rechecks the private pending challenge against the actual bytes, advances the counter, consumes the challenge and records a receipt. The signature leaves the function only after commit. A crash after commit and before delivery still needs a recovery policy. The synthetic test exercises tampering, wrong roles, wrong content, expiry, rollback, replay after restart and counter regression. It uses generated test keys. No physical passkey or browser ceremony has been qualified.

**Why I disagree with calling this hardware isolation today.** User verification alone does not establish the authenticator's hardware provenance. The existing passkey flow has no such enrollment guarantee. Even perfectly verified proofs cannot ensure a compromised console displayed the artifact the user thought they approved. The operator needs a trusted path to review the digest and identities. The [WebAuthn specification](https://www.w3.org/TR/webauthn-3/) describes the assertion and challenge semantics.

Before cutover, provision roots and encrypted material under a distinct OS identity, authenticate IPC peers, bind provisioning to an independent operator ceremony, implement revocation, rotation and recovery, protect against private-state rollback, rate-limit issuance, and remove the old broker's signing access. An operator token readable by Node cannot independently bootstrap that trust. The experiment borrows an immutable slice capped at 8 MiB. There is no memfd transport or constant-memory claim. A production transfer must prevent content changes between hashing and signing. A plain writable descriptor does not guarantee that.

## 2. Bound the approval picker

The picker reads up to 51 rows ordered by title and ID. Only the first 50 are described, decrypted on a cache miss and conditionally cached. The extra row tells the client whether to offer another page. Search escapes literal wildcard characters. The UI debounces prefixes, shares concurrent identical page reads inside a mounted queue, and clears the selection on navigation. The category filter explicitly covers the current page. The item drawer can request one ID directly. Selected versions remain pinned during refreshes and the broker checks them again on write.

A trigger-maintained tenant revision invalidates tags even for older SQL writers. Each tag also depends on the broker lifetime. The broker authenticates before considering 304. The queue skips the general vault listing and invalidates at the earliest visible request deadline even without a database write. It discards cached tags after a backwards clock change relative to the generating read. The in-process queue cache holds at most 256 tenants. The combined endpoint's first-page limit is a compatibility change. See contracts/v1/README.md for the migration.

I skipped the proposed automatic 64-item background sweep. On-demand fill bounds the work without opening credentials nobody selected or competing with foreground accounting writes. A full scan may still be useful as an explicit maintenance job. The bound applies to items processed, not bytes, database lock waits or total SQLite work. Indexed seeks still have a lookup cost, and the queue still lists all standing rules and restricted bindings when changed. Renames can move an item across a live cursor. A tag is never a permission check.

### Local endpoint sample

Run `node --import tsx scripts/approval-load.ts`. For 10,000 synthetic legacy items, one first page took 6.29 ms. Ten repeated full page responses had a 1.58 ms median and 5,487 body bytes each. Ten conditional hits had a 0.89 ms median and zero body bytes. The fixture checks that only 50 projections were populated. This measures Fastify injection including serialization. Network, browser rendering and a loaded production vault are outside that sample. The earlier 205.5 ms cold result returned the entire vault, so a per-item speedup ratio would be misleading.

## 3. Exercise real accounting and the Dostoevsky feed

The Rust writer uses host_nonces, model_budgets and model_charges. A nonce claim precedes the debit savepoint. A business refusal spends the nonce, and storage errors abort the group. The bounded worker drains available jobs without a fixed timer. Both the worker and deterministic fixture use the same commit function.

The new admission contract starts with a disposable database initialized by the actual TypeScript service, installs the engine schema and configures a five-unit embedding budget. The TypeScript side calls claimEmbedding. Rust takes a prepriced amount. In each writer/reader pairing the first reserve succeeds, its duplicate is refused, a fresh request is refused for insufficient funds, and its duplicate is refused too. After reopen, two nonce claims, zero available, one charge and the matching reservation in engine_events and engine_accounting must remain. TypeScript recovery can move the outstanding charge to held. The test checks the original reservation event separately. It checks the outbox boundary, not eventual consumer delivery.

I disagree with attaching a second live SQLite writer after a Node authorization check. While work waits in the queue a grant can be revoked, a workspace paused or a rate changed. The broker also handles host proof consumption, model choice, execution leases, dispatch and settlement. The safe next step is to queue before the final decision, give a single writer all authoritative checks, then release dispatch only on commit. Test cancellation, revocation during queueing, crash recovery and exact ledger reconciliation under load. The old 7.7× synthetic result is not a live throughput forecast.

The native matrix now includes unsafe store-level refusal and grouped admission, bringing it to seven of 51 cases. The remaining store and item flows often require real sign-in, session continuity and workspace routes. A simulated success for those operations would undermine the purpose of the matrix.

## 4. Compiler pressure

The bounded check now starts each compiler from a POSIX shell. The short-lived Node group enumerator exits first. The app and server configurations keep separate incremental build information. I added return types at the service, activity-feed and embedding-model boundaries, and moved approval and deposit DTOs to a dependency-free type module. Their original server exports remain available. I retained the inferred bundle schema type to avoid maintaining two independent descriptions of a changing payload.

| Local compiler run | Instantiations | TypeScript memory diagnostic |
|---|---:|---:|
| Earlier full check | 525,450 | 887,195 K |
| Intermediate incremental run | 402,770 | 740,187 K |
| Candidate with incremental disabled | 525,399 | 800,207 K |

The cold count barely moved. Incremental caching can skip work on a repeat run. It cannot guarantee a smaller first check. A type-only import can still make TypeScript traverse an implementation. Separate configs are not complete project-reference declaration boundaries. I disagree that the incremental result demonstrates a fix under a 500 MiB ceiling. These are compiler diagnostics, not cgroup peak RSS. This environment did not expose the earlier limit. Further work should isolate generated API declarations and measure a clean checkout and each group under an enforced limit, including process overhead. Keep the monolithic check as the reference.

## 5. Gateway measurements

The pure Rust example starts a fresh gateway with loopback HTTP, a generated bearer token and disposable data. One blocking client publishes single events and another long-polls the read endpoint. It checks payloads and offsets, excludes the first 100 events from the samples, and reports nearest-rank quantiles. Delivery runs from publish start until the subscriber receives and checks the bytes. Throughput includes draining the subscriber. I used exact samples for these small trials. Space grows with the sample count, capped at 100,000. Sorting happens after timing. There is no fixed 3 MiB RSS claim.

Both gateways were local locked release builds. A is ada4863b8536e614ca08b1dd4e5318a39114f4fb and B is the vendored P16.2 subset. The executable SHA-256 values for this comparison were `200689bc82534ca3ddd2aa18c6fa9f232b1b0014e8cc2855f6bab18866122e10` and `1784917d24df544adad475d95e6577d6aa4c88c7dfb4ef15cfec96a5533622a9` respectively. The archive contains source, not these executables.

The first stream comparison overlapped with conformance activity. With 2,000 measured events per run in A/B/B/A order I saw 136, 394, 546 and 130 events/s. Delivery p95 ranged from 488 ms to 9.68 seconds. The reader fell behind. Removing Node from the measurement client does not isolate host scheduling or disk contention. To distinguish backlog from the cost of one delivery I added a paced mode that waits for the reader after each event.

### Repeat after the build and conformance jobs

Each trial used 1,000 measured events and a new gateway. All 8,800 payloads and offsets including warmups matched. A browser installer attempted a download during part of the stream run. These are shared-host measurements. Run the commands in native/README.md on a dedicated runner to reproduce.

| Mode | Build | Events/s | Publish p50 / p95 / p99 (µs) | Delivery p50 / p95 / p99 (µs) |
|---|---|---:|---:|---:|
| paced | B | 924 | 139 / 1485 / 20200 | 192 / 2130 / 21477 |
| paced | A | 221 | 333 / 8725 / 34505 | 754 / 13535 / 52204 |
| paced | A | 443 | 392 / 4489 / 18470 | 580 / 5658 / 18198 |
| paced | B | 319 | 834 / 7543 / 15948 | 1084 / 8957 / 19218 |
| stream | B | 1001 | 136 / 3326 / 16172 | 25592 / 112833 / 153382 |
| stream | A | 811 | 291 / 4683 / 8858 | 191649 / 245384 / 270421 |
| stream | A | 571 | 179 / 3594 / 26234 | 491402 / 828072 / 834788 |
| stream | B | 1612 | 321 / 2326 / 4530 | 1791 / 10469 / 14026 |

P16.2 had higher throughput in both stream comparisons. The paced comparison reversed order between pairs. This evidence supports retaining the current vendored build while profiling it further. It does not settle an engine-wide speed ranking or establish service-level latency. The direct harness omits the TypeScript broker, workflow worker and downstream fan-out. A deep subscriber backlog can dominate perceived latency even with fast publish calls.

## Validation and release decision

This remains an integration candidate. I ran the following on Linux x86-64 with Node 24.24.0 and Rust 1.101.0, outside the pinned release environment.

- Package compilation, npm run typecheck, cold tsc with incremental disabled, ZEO token lint and the Next production build passed. Next generated all 20 pages and warned about the existing named version import in app/layout.tsx.
- The three focused approval tests passed. They cover old-writer invalidation, pinned approval and revocation, tenant separation, literal prefixes, duplicate titles, conditional reads, rollback, expiration and detail lookup.
- Nine Rust tests passed across the original workspace run. After the admission iterator cleanup the eight core and CLI tests passed again.
- All 51 TypeScript conformance cases passed. The seven-case native matrix passed 20 runs including six cross-language transfers.

The installed CLI and live broker still use TypeScript. The Rust client is experimental. Production migration requires authenticated enrollment and recovery, live authorization parity, audit and rollback exercises, and cross-platform builds on the pinned toolchains. Run the full npm suite, the nine-group shell check under a measured cap, the vendored workflow suite and platform signing checks before release. No production vault, production key or provider was used.

### Browser qualification

The system launcher lacked its Chromium executable. I used a temporary headless Chromium 143 installation outside the repository. The full browser run passed theme, activity, search and restart checks and reached grant bundle submission after passkey sign-in. The CLI failed at bundle submit. The host bridge needs a Unix socket and an independent local bind returned EPERM. The wrapper suppresses the CLI's underlying error, so the exact cause remains unconfirmed. Repeat the full browser run on a socket-capable host.

The independent `node --import tsx scripts/approval-browser.mjs` test passed against the built console and a disposable broker. It seeds a synthetic waiting login directly, visits both pages, searches by title, verifies an item without a username is disabled, observes both 304 responses through the Next proxy and checks that a version change clears the selection. This covers the new picker and polling path. The test does not grant access or simulate host delivery.
