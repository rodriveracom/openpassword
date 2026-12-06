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
| `call` | `cookie`, `method`, `path`, `body`, `key`, `headers`, `as` (`requester` or `keeper`: speak with that enrolled host's proof, and the requester's bearer) (all but `method` and `path` optional) | `status`, `code`, `replayed`, `body` |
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
| `ssh_setup` | | Enrolls a keeper host and a requester host and binds a grant to the second. `cookie`, `grant`, `requester`, `keeper` |
| `ssh_approve` | `id` | The request is approved, as the console does it for the owner after a passkey |
| `repeated_stop` | | starts a broker process, stops it while a request is arriving and delivers further stop signals. `running_after_repeat`: the broker was still running after the further signals. `answered`: the arriving request then received its answer. `exit`: the exit status |
| `foreign_socket` | | hands a broker a socket away from the loopback address while a caller waits on it. `refused`: the broker's error code. `answered`: the caller received anything. `exit`: the exit status |

A reply is `{"ok": true, "result": ...}` or `{"ok": false, "message": TEXT}`; the second always fails the case.

## Case files

`cases/NAME.json` holds `steps`. A saved value may also stand inside a longer text as `${name}`, for example in a path. A step is a driver request with, optionally, `expect` (fields of the result, compared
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
`/v1/openapi.json`, `/v1/chat/completions`, `/v1/embeddings`, `/v1/models` and `/v1/delegation/check` are answered without it.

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

A wrong count is refused before the broker touches its store. The socket itself is checked when the broker starts to
listen, so a descriptor that cannot be listened on, or a foreign socket, is refused after the store has been opened: a
first start refused for either reason leaves a new store behind, which a corrected start then uses. Nothing is accepted
from a foreign socket: a caller waiting on it gets no answer.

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

## Chat settings: `reasoning_effort` and `max_completion_tokens`

`POST /v1/chat/completions` takes two more fields beside the ones it had, both passed to the provider unchanged and only
on a connection to a provider that takes them (`openai`); on any other provider they are refused with 422.

- `reasoning_effort` is one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`. Any other value is refused with 422.
- `max_completion_tokens` is a positive whole number. It is the bound on what the model may write, as `max_tokens` is, and
  one of the two is required. Giving both is refused with 422, even when they are equal. The bound, whichever field
  carries it, may not exceed the lease's `max_tokens` (403, as before), and it is what the budget reserves against.
  `max_completion_tokens` already counts the tokens the model reasons with, so the reservation is that cap itself at the
  highest completion rate of the tariff (the larger of its output and reasoning rates), with nothing added for reasoning.
  `max_tokens` is reserved as it always was, with the tariff's reasoning allowance added to it.
- `reasoning_effort` is checked against the list above and no further: which models take it, and which of its values, is
  narrower than that list and is the provider's to say. A model that does not support the value is refused by the
  provider, and the call ends as any refused provider call does on this route: 502, with the reservation held as for any
  such call.
- The model name is passed exactly as given and must be exactly the lease's model: there is no aliasing.
- A request without the new fields is as it was.

### A grant that supplies a missing length limit

A model lease may set `"add_missing_limit": true` (off unless asked for; grants made before the setting stay off). On such
a grant, a chat request with neither `max_tokens` nor `max_completion_tokens` is not refused: the broker adds the lease's
`max_tokens` as `max_completion_tokens` on `openai` and `moonshot`, and as `max_tokens` on every other provider, and
changes nothing else. A request that states a bound is read and reserved as on any other grant. What bytes reach the
provider is described [below](#what-bytes-reach-the-provider).

- The added bound is what is reserved against the budget and held to the lease, as if the caller had sent that field. On
  `openai`, `max_completion_tokens` is reserved as it is; elsewhere, `moonshot` included, the tariff's allowance for
  reasoning is reserved on top.
- The idempotency key works as before: a key that was claimed is refused (409), whatever the second request holds. The
  digest stored with the call is of the caller's request, without the added bound.
- The call's activity events, its line in the consumption report and a held charge say
  `limit added by OpenPassword: N`.
- An embeddings lease takes no such setting (422).

## Chat settings: `response_format`

On a connection to a provider that takes it (`openai`; on any other it is refused with 422), `POST /v1/chat/completions`
takes `response_format` as exactly one of `{"type":"text"}`, `{"type":"json_object"}` or
`{"type":"json_schema","json_schema":{"name":...,"description":...,"schema":{...},"strict":...}}`, where `name` is 1 to
64 letters, digits, `_` or `-`, `description` (optional) is at most 4,000 characters, `schema` is an object passed on as
it is and `strict` (optional) is true or false. Any other key or value is refused with 422. The whole field counts toward
the size the budget reserves from, and the request as a whole stays within the 64 KiB limit.

## Chat messages: names and tool text parts

An `assistant` message that calls tools may leave `content` out, as well as make it null.

A `system`, `developer`, `user` or `assistant` message may carry `name`, 1 to 64 letters, digits, `_` or `-`. A `tool`
message's `content` is a string, as before, or a list of 1 to 128 parts, each exactly `{"type":"text","text":...}`, with
at most 64,000 characters in all. Other part types and other keys are refused with 422. Both are passed to the provider
as given, on every provider, and count toward the size the budget reserves from.

## Chat size limits

A chat request holds at most 512 messages, 128 tools, 128 tool calls in one assistant message and 1 MiB in all (413
beyond that size). The limits on single strings are unchanged.

## What bytes reach the provider

By default the broker sends the provider its own JSON serialization of the request it validated: members may be in
another order than the caller wrote them, numbers and spaces are rewritten, and `"stream":false` is added where `stream`
was left out.

Embeddings requests, and chat requests in three cases, are instead sent in **the caller's exact bytes**: when the grant
has the length-limit setting, when the request has `response_format`, or when it asks for
`"stream_options":{"include_usage":true}`; never on a `remote_gateway` connection. The broker inserts only what is
missing, before the final `}`, changing no other byte: the grant's limit, where it adds one, and on a streamed request
without `stream_options`, `"stream_options":{"include_usage":true}`. Before sending bytes it
did not write, the broker refuses with 422: a name given twice in any object, invalid UTF-8, a byte order mark, a
`max_tokens` or `max_completion_tokens` not written as a plain whole number, and anything that validation would read
differently from the bytes. A `__proto__` member is refused on every request, as before.

A chat budget reserves from the larger of the size of the broker's serialization and of the bytes sent, so spaces in a
request sent as written count too. Other streamed requests are the broker's serialization with
`stream_options.include_usage` added, as before.

`stream_options` is exactly `{"include_usage": true or false}` and only goes with `"stream": true` (422 otherwise). A
grant with a spending limit is settled from the reported usage, so `false` is refused there (422) rather than changed.
Without a spending limit it is passed on as given.

## Embeddings

`POST /v1/embeddings` has the shape of the OpenAI route and is budgeted like `/v1/chat/completions`: the same grant and
model lease (the model must be the lease's, each call uses one of its calls), the same idempotency header, and a budget
reserved before the provider is asked and settled on what the provider reports. Only the model `text-embedding-3-large`
is offered (3072 numbers a vector); `OPENPASSWORD_EMBEDDING_MODELS` (`id:length,id:length`) names the models offered
instead. The provider key never leaves the broker, and a redirect from the provider is refused.

- The request is `{"model": ..., "input": ..., "encoding_format": ...}`. `input` is a text, a list of texts, a list of
  token ids (one input) or a list of such lists. `encoding_format` (optional) is `float` or `base64`. Any other field,
  `dimensions` and `user` included, is refused as invalid (422).
- The request is sent to the provider in the caller's exact bytes, under the conditions in
  [what bytes reach the provider](#what-bytes-reach-the-provider). With no `encoding_format`, the answer is in floats.
  (Earlier releases wrote the body again and added `"encoding_format":"float"`.)
- At most 64 inputs; 32,000 characters in each text and 200,000 in all; 8,192 tokens in each token array and 100,000 in
  all; and a body of 1 MiB. More is refused with 413.
- The answer is `{"object":"list","data":[{"object":"embedding","index":n,"embedding":[...]}],"model":...,"usage":
  {"prompt_tokens":n,"total_tokens":n}}`. The broker returns it only if there is one vector for each input, each exactly
  the model's width in the format asked for (that many numbers, or the base64 of four bytes for each: 12,288 bytes for
  3,072); otherwise nothing is returned (502). What the provider says it used is charged; without a usable
  count the spend is unknown and the reservation stays held.
- The budget is reserved from the size of the input (at most a token for each byte, with a small allowance per text;
  token ids are counted exactly).
  Only an answer that turns the request away unprocessed (400, 401, 403, 404, 422 or 429), or a request that was never
  sent, returns the whole reservation; any other outcome after the request went out holds it: any other status (other
  4xx answers included, as 408, 409, 410 or 413, and every 5xx), an unreadable answer, a timeout. A broker that has
  released its vault to the next one holds a reservation in every such case, a refusal of the first kind included: the
  hand-over file records a call as confirmed or ambiguous, and an ambiguous one is held. An exhausted budget
  is refused with 402.
- A tariff for embeddings has `"kind": "embedding"` and states `input` only: no `output`, cache or reasoning rate, no
  reasoning allowance and no usage `mapping` (a tariff that carries one is refused), and the charge is the input tokens the
  provider reports at the input rate. A grant with an embeddings tariff is refused (422) unless its connection's provider has embeddings and its model is one offered for them, and such a model there takes no other tariff. An embeddings tariff is refused for chat. A model that is offered for embeddings is refused on the chat route. Tariffs without `kind`
  are as before.
- Each call appears in the consumption view with its input tokens, as chat calls do (`<provider>.embeddings`).

## Leased SSH access

A requester asks for a short-lived user on a target host with a public key it just made. The owner approves that exact
request with a passkey, bound to the request's digest. The host's keeper reads a signed, complete list of the leases it
should hold and reports each one ready or removed. One certificate is issued for one lease, once. Every refusal below has
a status and a code, and a case in `ssh.lease.lifecycle` or a test where the case driver cannot reach it (a refusal that
needs a passkey assertion or the passing of time: `ssh_request_changed`, `ssh_request_denied`, `ssh_request_expired`,
`ssh_target_changed`, `ssh_grant_unbound`).

| code | status | meaning |
| --- | --- | --- |
| `ssh_grant_unbound` | 403 | The grant is not bound to an enrolled host. |
| `ssh_host_unavailable` | 503 | The keeper has not polled for 60 seconds, or the target holds as many leases as it may. |
| `ssh_host_not_ready` | 409 | The lease is approved but the keeper has not reported it ready. |
| `ssh_lease_invalid` | 409 | The call does not fit the lease's state: a second issue, or a keeper report out of order. |
| `ssh_lease_ended` | 410 | The lease has ended, or is ending. |
| `ssh_request_changed_under_key` | 409 | The idempotency key was used for a different request. |
| `ssh_requests_open_limit` | 429 | The grant already has three open requests. |
| `ssh_passkey_required` | 403 | The owner has no passkey enrolled, so nothing can be approved. |
| `ssh_request_changed` | 409 | The digest shown to the owner is not the digest of the stored request. |
| `ssh_request_denied` | 403 | The owner denied the request. |
| `ssh_request_expired` | 410 | Nobody decided within 600 seconds. |
| `ssh_request_not_approved` | 409 | The request is still waiting for the owner. |
| `ssh_target_changed` | 409 | The target was edited or retired after the request was made, or an edit would move leases that are still on the host. |
| `ssh_target_invalid` | 422 | The target's source prefixes or keeper host are not acceptable. |
| `ssh_public_key_invalid` | 422 | Expected exactly one `ssh-ed25519` public key. |
| `ssh_lifetime_invalid` | 422 | A lease or login time outside what the target allows. A lease is at least 300 seconds, so that it outlasts the host's two minutes to make the user and leaves room to issue; a login window is at least 60 seconds and no longer than the lease. |
| `ssh_cleanup_unverified` | 409 | The owner tried to clear an unclean lease before the keeper reported it removed with every count zero. |

### Lifecycle rules the cases rely on

- **Announced leases.** A lease is announced when a signed list the keeper fetched names it. One that ends before that
  (the requester or owner ends it, or the target is retired) cannot be on the host: the broker closes it as `removed`
  itself, and nothing waits for a report. An announced lease may be on the host, and stays so until the keeper reports it
  `removed` with at least one count and every count zero (a verified removal). An `unclean` report, or a removal with a
  non-zero or missing count, does not close it, and takes back any earlier verified removal.
- **Approval checks again.** At approval, in the same transaction, the broker checks the requester's live authority: the
  grant is still active and unexpired, still bound to the host that asked, that host is still enrolled and its issuer
  still allowed (`ssh_grant_unbound` otherwise), and the broker is not paused. It checks the grant is still allowed on
  the target, the keeper has polled within 60 seconds, and the host's limits hold: places (a lease that is made, in use,
  or announced and not yet verified removed, whether `ending`, `failed`, `expired` or `unclean`, keeps its place), at most
  four being made at once, and fewer than three `unclean` until the owner clears them. The three limits are counted
  apart. A refusal is `ssh_target_changed` or `ssh_host_unavailable`. A paused broker makes no approved lease: it stays
  approved and fails if the pause outlasts the two minutes to make it.
- **Approved, not yet announced.** A lease approved against one revision of a target is made only under that revision:
  an edit of the target closes every approved lease the keeper has not been told of (state `removed`, audit event
  `SSH lease closed before it was made: the target changed`), and a poll closes any that an edit missed instead of
  promoting it.
- **Editing a target.** While announced leases are not yet verified removed, the keeper host, the source prefixes and the
  grants of the target do not change, and a retired target is not brought back: the edit is refused with
  `ssh_target_changed`. End the leases and wait for their removal first. A name or a limit may change.
- **Retiring a target.** Its leases end. The old keeper keeps a restricted channel until every announced lease is
  verified removed: `poll` answers with a signed, empty list (remove everything) and nothing new is made; `report` takes
  only `removed` and `unclean`. After that the channel is closed.
- **Unclean leases.** An `unclean` lease counts against its host's budget of three. When the keeper reports it `removed`
  with at least one count and every count zero, the owner may `POST /admin/ssh/leases/{id}/clear`: the lease becomes
  `cleared`, no longer counts, and the audit trail records `SSH unclean lease cleared by owner`.
- **Withdrawal and timeout.** A request the requester ends before anyone decided ends as `expired`, the same state as a
  request nobody decided on within 600 seconds. The audit trail tells them apart: `SSH request withdrawn` against
  `SSH request expired undecided`.

### An earlier build's database

The lease tables are unreleased. A database made by an earlier build should be empty or drained before this one opens
it. If it is not, the migration treats every lease that was ever approved as announced, so that none is closed without
the keeper's report; leases that were already `ending`, `failed`, `expired` or `unclean` then keep their places until a
verified removal is reported.
