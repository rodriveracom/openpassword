# Contract cases

Cases that every implementation of the broker must pass, driven from outside. A case is data; each implementation
brings a driver that speaks the lines below. `scripts/conform-driver.ts` drives this one.

On a build or gate host, at the checkout root, without sudo (Python 3.10 or later, standard library only):

```sh
make conformance
```

A second implementation joins with another `--driver NAME=COMMAND`. Every case then runs for each ordered pair of
writer and reader, so a store written by one is also opened by the other.

## Driver protocol

One JSON object per line in, one per line out, until end of input (which closes the broker and exits 0).

| op | fields | result |
| --- | --- | --- |
| `open` | `dir` | |
| `sign_in` | | `cookie`: a console owner session, before any administrator exists |
| `call` | `cookie`, `method`, `path`, `body`, `key`, `headers` (all but `method` and `path` optional) | `status`, `code`, `replayed`, `body` |
| `drain` | | the broker now refuses new requests, as before an upgrade |
| `release` | | the broker hands over and finishes its calls. `refused`: a handover code, or null. `running`: calls it was still finishing |
| `release_request` | `text` | `attempt`: the attempt a hold file with that text asks a serving broker to release for, or null |
| `hold_stage` | `text` (absent when there is no hold file) | `stage`: `wait`, `prove` or `open`. `attempt`: the one to prove, or null |
| `listen_plan` | `listen_pid` (`self`, `other` or absent), `listen_fds` (optional) | `held`: a socket was handed to the broker. `refused`: a socket code, or null |
| `age_writes` | `seconds` | every saved console write is now that much older |
| `kept_writes` | | `claims`: keys still taken. `answers`: saved answers still stored |
| `format` | | `level`: the store's format, or null without a record. `writer_recorded` |
| `set_format` | `level` | the record now holds that level, as a newer release would leave it; null removes the record |
| `damage_format` | `how` | the record is replaced by a damaged one: `extra_row`, `missing_column` or `unsafe_level` |
| `writer` | `set` (optional) | `writer`: the recorded writer, after replacing it when `set` is given |
| `operator_token` | `how` | `damage` makes the operator token unusable; `restore` puts it back |
| `reopen` | `how` (optional) | closes and opens the store again; `handover` opens a broker that can hand over. `refused`: a store code, or null |
| `repeated_stop` | | starts a broker process, stops it while a request is arriving and delivers further stop signals. `running_after_repeat`: the broker was still running after the further signals. `answered`: the arriving request then received its answer. `exit`: the exit status |

A reply is `{"ok": true, "result": ...}` or `{"ok": false, "message": TEXT}`; the second always fails the case.

## Case files

`cases/NAME.json` holds `steps`. A step is a driver request with, optionally, `expect` (fields of the result, compared
with their JSON type), `counts` (lengths of lists in the result) and `save` (name a field, used later as `"$name"`).
`{"do": "switch"}` closes the writer and opens the same store with the reader. Only codes are compared, never text.

## Refusal codes

The set grows as refusals are touched; a refusal without a code is not yet part of the contract.

| code | status | meaning |
| --- | --- | --- |
| `write_key_invalid` | 400 | The `Idempotency-Key` is not 16 to 100 letters, digits, `-` or `_`. |
| `write_key_reused` | 409 | The key was used for a different workspace, method, path or body. |
| `write_in_progress` | 409 | The first attempt is still running. |
| `write_outcome_unknown` | 409 | The first attempt was interrupted or failed with a server error. It is not run again. |
| `write_answer_expired` | 409 | The first attempt was answered, with success or refusal, and the answer is no longer kept. |

## Protocol version

Requests under `/v1/` carry exactly one `OpenPassword-Protocol-Version: 1`, checked before the body is read.
`/v1/openapi.json`, `/v1/chat/completions`, `/v1/models` and `/v1/delegation/check` are answered without it.

| code | status | meaning |
| --- | --- | --- |
| `protocol_incompatible` | 426 | `reason`: `header_missing`, `header_duplicated` (sent twice, or a list) or `version_unsupported`. |

## Store format

The table `store_format` has one row (`id` 1): `level`, the oldest format a release must read to open the store;
`writer`, the version that last opened it; `written`, when, in milliseconds. This contract is level 1, and a store
without the record is level 1. Opening a store records the writer and never raises the level. A release that finds a
higher level than it reads, or a damaged record, refuses to open the store and changes no vault data and creates no
credential file. A record is sound when the table holds exactly one row, `id` 1, with a positive whole `level` and
`written`, neither above 2^53 - 1, and a non-empty `writer`; a later release may add columns.

| code | meaning |
| --- | --- |
| `store_format_newer` | The store's level is higher than this release reads. |
| `store_format_unreadable` | The record is not sound. |
| `operator_token_unusable` | An existing operator token file is not a private regular file holding a token. Nothing in the vault is changed. |

## Held socket

A service manager may keep the listening socket and hand it to the broker as descriptor 3, naming the process in
`LISTEN_PID` and the count in `LISTEN_FDS`. Variables naming another process are ignored. The broker takes exactly one
socket, listening on 127.0.0.1 at its configured port. While it closes it answers the requests that still reach it, and
waiting activity reads return at once; a connection it has not accepted waits for the next broker, and a new one it has
accepted is answered when its request arrives. Five seconds after closing began, a connection with no request that has
arrived in full, headers and body, and is still being answered is dropped; a request that has arrived in full is
answered however long that takes. A kept-alive connection idle between requests may be closed at once, and one
whose next request had only partly arrived together with the previous one counts as idle. A connection closes
once every request it has sent is answered; an answer prepared while closing that is the last one owed says that it
ends the connection. This covers an answer completed before closing began and not yet delivered. A count other
than one is refused before anything is opened. The socket itself can only be checked by listening on it, which happens
after the store is open: a start refused because of the descriptor or its address has already recorded its writer,
created any missing key files and started its engines, and it closes them again.

A held socket starts the broker whenever a caller is waiting, so an updater holds the broker itself, with a file it
names in `OPENPASSWORD_HOLD_FILE`. Absent, the broker serves. Reading `prove ATTEMPT` (1 to 64 letters, digits or
`-`), it opens the store, becomes healthy and accepts nobody. Anything else keeps it from opening the store. A broker
that has opened the store and then reads anything but `prove` or absence closes and exits; an updater still waits for
the process to be gone before it touches the store. For an attempt it writes `status` (`ok` or `failed`), `attempt`,
`version` and `pid` to `OPENPASSWORD_PROOF_FILE`, `ok` only while that attempt is still asked for; each new attempt is
checked afresh, and the report is removed when the stage moves on.

| code | meaning |
| --- | --- |
| `listen_socket_invalid` | The count is not exactly one, or the descriptor cannot be listened on. |
| `listen_socket_foreign` | The socket is not on 127.0.0.1 at the configured port. |

## Stopping

SIGTERM or SIGINT stops the broker: it accepts no new connection, finishes the requests it has and exits with status 0.
A further delivery of either signal changes nothing; the service manager decides when to end a broker that takes too long.

## Handover

Two brokers share the held socket, and one of them writes the vault. A broker with a held socket and a directory named
in `OPENPASSWORD_HANDOVER_DIR` (private, outside the vault directory) releases when its hold file reads
`release ATTEMPT`; a broker that starts and reads that waits. To release, it stops accepting, refuses new model calls
(`broker_updating`), finishes the requests that write the vault and every model call not yet sent to its provider, ends
its engines, empties the database log, lists the model calls still running, makes its database read-only and lets go of
the vault. It then writes `status` `released`, `attempt`, `version`, `pid` and `running` to the proof file, or `status`
`refused` with a `code`. A refusal before it stopped accepting changes nothing, and a later attempt is heard. A broker
that fails after that (`handover_timeout`, `handover_store_busy`) cannot serve again: it finishes what it had admitted
and exits. An updater stops a broker that does not report, and still waits for the process to be gone.

From the moment it starts to release, a broker answers every new request but health with `broker_updating`; requests it
had already admitted are served. A released broker finishes its listed calls for at most
60 seconds, then ends the rest: a stream with a last event whose data is
`{"error":{"code":"broker_update_interrupted", ...}}` (the event before it may be incomplete), a call not yet answered
with that code. It exits when they are over.

It records nothing in the vault. For each listed call it leaves `EXECUTION.settle.json` in the directory: `execution`,
`outcome` (`confirmed` or `ambiguous`), `status` (the provider's, or null) and `usage` (the provider's report with every
value that is not a number or an object replaced by null). Files appear whole. The list is `release-ID.json`: `pid`,
`deadline` in milliseconds, `executions`. A broker that serves, never one still proving itself, records each result
once, in one transaction, only while the call is unrecorded, and then removes the file. A listed call without a result
is recorded `ambiguous`, its charge held, once its broker is gone or ten seconds past the deadline. A starting broker
leaves the charges of listed and delivered calls reserved and holds the others. A file that cannot be read is renamed
to end in `.refused`.

| code | status | meaning |
| --- | --- | --- |
| `broker_updating` | 503 | Nothing was sent to the provider and nothing is billed. With `Retry-After`; a client may send it again. |
| `broker_update_interrupted` | 502 | The call was sent and may be billed. It is not retried without asking. |
| `handover_unconfigured` | | No held socket, or no handover directory. Nothing changes. |
| `handover_repeated` | | This broker was already asked to release. |
| `handover_in_progress` | | An earlier handover still has unrecorded calls. Nothing changes. |
| `handover_timeout` | | Requests in progress did not finish within ten seconds. |
| `handover_store_busy` | | The database log could not be emptied. |

`handover_directory_unsafe` stops a broker from starting.

## Console writes

`/admin/` and `/profile/` writes sent with an `Idempotency-Key` header are applied at most once per signed-in session
and key. A repeat within five minutes receives the saved answer with `OpenPassword-Replayed: true`, without a second
passkey approval. A saved answer becomes due for removal after those five minutes and a claim after 24 hours. A broker
removes what is due when it opens the store, on a one-minute timer while it runs, and before a keyed write, whether or
not another change is made; this is not a wall-clock guarantee.
The key stays claimed for 24 hours. Once the route has been reached the key is spent, refusals
included, because a route can use up a one-time ticket before it refuses; a corrected request needs a new key. A request
turned away before that (an invalid key, no session, a pending passkey approval, a draining broker) leaves the key free.
Sign-in, sign-out, switching workspace and revealing a stored value ignore the header.

## Gemini image generation

A Google Gemini connection (`google_gemini`) holds one API key, pasted by the owner. The operation
`gemini.image.generate` calls `POST /v1beta/models/{model}:generateContent` on `generativelanguage.googleapis.com`, and
the key travels only in the `x-goog-api-key` header, never in the address.

- `model` is required and must be `gemini-3.1-flash-image`, the only model for now.
- `prompt` is required text of at most 4000 characters. `aspect_ratio` is optional: `1:1`, `2:3`, `3:2`, `3:4`, `4:3`,
  `4:5`, `5:4`, `9:16`, `16:9` or `21:9`. `count` is optional and may only be `1`: the broker returns one image for one request. That limits what the broker hands back; it is not a promise about how the provider bills a request.
- The connector builds the whole request from these fields (the prompt, an image-only response and the ratio). An agent
  supplies no other field of it; any other argument is refused as invalid arguments (422) before the provider is called.
- The answer is returned as a sealed artifact, not inline: `artifact.artifact_id`, `content_sha256`, `size_bytes`,
  `media_type` (`image/png`, `image/jpeg` or `image/webp`) and `filename` (`image.png`, `image.jpg` or `image.webp`).
  The agent fetches the bytes from `GET /v1/artifacts/{id}` within 15 minutes, with the grant that made the call. The
  provider's answer is read under a 24 MiB cap and the image must be at most 10 MiB. The image returned is the final
  inline part of one of those three types, matched exactly (a name such as `constructor` is no type); its data must be
  plain base64 that decodes to bytes beginning as that type does (PNG signature for `image/png`, JPEG start of image for
  `image/jpeg`, RIFF with WEBP for `image/webp`). An answer without such an image makes no artifact.
- Making an image costs money, so each call needs the owner's approval, bound to the request, like any other operation
  that acts on the owner's account: the first call answers `approval_required` and the provider is not asked until it is
  approved. A call refused for its arguments (422) or because artifact storage is full (409) never reaches approval.
- Artifacts that have expired are removed from the store by any broker request that handles artifacts, and by a timer, not
  only by a mail operation. A workspace may keep at most 256 MiB (sealed size) in artifacts that have not expired, whichever
  operation made them: every artifact, mail pages and receipts included, is stored through one routine that enforces
  this. A new image call is refused with 409 when the limit is already reached. Any artifact that would not fit is not
  stored, and the outcome carries the code `ARTIFACT_STORAGE_FULL`.
- After the provider answers, and before the image is stored, the connection is checked again. If it has been retired, or
  changed in any way that raises its revision (a new key included), nothing is stored and the call is refused with 409
  `Connection changed`; the record of the call is kept, and a repeat of it is refused with the same 409.
- An artifact stored without a media type or filename (an earlier shape) is still downloaded as
  `application/octet-stream` with the attachment filename `receipt`.
