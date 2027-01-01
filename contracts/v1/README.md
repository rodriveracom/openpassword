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
| `call` | `cookie`, `method`, `path`, `body`, `key`, `headers`, `as` (`requester` or `keeper`: speak with that enrolled host's proof, and the requester's bearer) (all but `method` and `path` optional) | `status`, `code`, `replayed`, `release_named` (the `OpenPassword-Release` header is present and is `X.Y.Z`, optionally with `+` and 12 hex digits), `body`. A successful `/v1/device/token` also returns `authorization` with the bearer header value. An invocation awaiting approval returns `approval_path`, the admin approval path for its execution. |
| `linkedin_reply` | `how` (`created`, `lost`, `bad_receipt` or `wrong_status`) | The synthetic provider serves one reply on the next LinkedIn post attempt. |
| `linkedin_requests` | | `requests`: JSON bodies sent to the fixture's LinkedIn Posts endpoint, in dispatch order, since this driver started. |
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
| `later` | `seconds` | A time that many seconds from now, on a whole second: `at` (text) and `end` (seconds) |
| `ssh_approve` | `id` | The request is approved, as the console does it for the owner after a passkey |
| `repeated_stop` | | starts a broker process, stops it while a request is arriving and delivers further stop signals. `running_after_repeat`: the broker was still running after the further signals. `answered`: the arriving request then received its answer. `exit`: the exit status |
| `foreign_socket` | | hands a broker a socket away from the loopback address while a caller waits on it. `refused`: the broker's error code. `answered`: the caller received anything. `exit`: the exit status |

A reply is `{"ok": true, "result": ...}` or `{"ok": false, "message": TEXT}`; the second always fails the case.

## Case files

`cases/NAME.json` holds `steps`. A saved value may also stand inside a longer text as `${name}`, for example in a path. A step is a driver request with, optionally, `expect` (fields of the result, compared
with their JSON type), `counts` (lengths of lists in the result) and `save` (name a field, used later as `"$name"`).
A string that is `"$name"` becomes the saved value; `${name}` inside a longer string inserts it. A numeric part of a field
name picks from a list.
`{"do": "switch"}` closes the writer and opens the same store with the reader. Only codes are compared, never text.

## LinkedIn text posts

`linkedin.post` takes literal commentary. The approval shows the caller's full string. Before a provider write, the broker escapes LinkedIn's reserved `little` characters, including input backslashes, and preserves line feeds and tabs. Empty or whitespace-only text, text made only of whitespace and zero-width joiners (a joiner alone shows nothing, so it is not content), control and format characters other than line feed, tab and zero-width joiner, lone surrogates, Unicode line and paragraph separators, and encoded text over 3,000 UTF-16 code units are refused with 422 before any approval is created. The 422 message names the rule that refused the text, and for a forbidden character it gives the code point. Zero-width non-joiners and the emoji tag characters (U+E0020 to U+E007F) are format characters, so they are refused too; this is deliberate, and only the joiner is allowed.

After approval, HTTP 201 with a numeric LinkedIn share or UGC post URN in `x-restli-id` records `confirmed` with `result.stage: created` and `result.post_id`. A lost response, invalid receipt or other response status records `ambiguous`. The same request key replays the recorded outcome across broker restarts without a second provider call. A post created before this upgrade keeps its recorded outcome. An undecided or approved post awaiting dispatch from before this upgrade requires a fresh request key and approval.

## Refusal codes

The set grows as refusals are touched; a refusal without a code is not yet part of the contract.

| code | status | meaning |
| --- | --- | --- |
| `write_key_invalid` | 400 | The `Idempotency-Key` is not 16 to 100 letters, digits, `-` or `_`. |
| `write_key_reused` | 409 | The key was used for a different workspace, method, path or body. |
| `write_in_progress` | 409 | The first attempt is still running. |
| `write_outcome_unknown` | 409 | The first attempt was interrupted or failed with a server error. It is not run again. |
| `write_answer_expired` | 409 | The first attempt was answered, with success or refusal, and the answer is no longer kept. |
| `list_moved` | 409 | The item a page cursor was cut at is gone or renamed. The owner returns to the first page. |
| `page_out_of_date` | 409 | An approval or rule does not say which item version and category the console showed. The page is reloaded. |

## Protocol version

Requests under `/v1/` carry exactly one `OpenPassword-Protocol-Version: 1`, checked before the body is read.
`/v1/openapi.json`, `/v1/chat/completions`, `/v1/messages`, `/v1/embeddings`, `/v1/models` and `/v1/delegation/check` are answered without it.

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

## Gemini image generation

A Google Gemini connection (`google_gemini`) holds one API key, pasted by the owner. The operation
`gemini.image.generate` calls `POST /v1beta/models/{model}:generateContent` on `generativelanguage.googleapis.com`, and
the key travels only in the `x-goog-api-key` header, never in the address.

- `model` is required and must be `gemini-3.1-flash-image`, the only model for now.
- `prompt` is required text of at most 4000 characters, with no hidden characters: the owner approves the prompt as
  shown, so format, surrogate and private-use characters (bidirectional overrides and zero-width marks among them) and
  control characters other than line breaks and tabs are refused (422), the same rule as for approved Threads and
  Bluesky text. `aspect_ratio` is optional: `1:1`, `2:3`, `3:2`, `3:4`, `4:3`,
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
  The owner may instead approve a number of calls when giving the access (`call_budget`, 1 to 1000): those calls are
  made at once until the number is used or the access ends, each recorded as an event. The same applies to
  `gemini.image.edit` and `stored_secret.reveal`, and to nothing that publishes or sends.
- The provider has 180 seconds to answer an image call.

**Provider failures.** A call the provider refused or failed answers `failed_safe` or `ambiguous` with
`normalized_error` `{code: 'REQUEST_REFUSED', message}`, where `message` is `provider_rejected` (a 4xx answer),
`provider_error` (5xx), `provider_timeout`, `provider_unreachable` or `provider_unavailable`. The first two add
`http_status` and, when the provider's error body names a documented error that OpenPassword knows,
`provider_code` and `provider_type`. No other provider text is passed on.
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

## Gemini image editing

`gemini.image.edit` makes one edited image from a prompt and up to eight PNG reference images, on the same
`google_gemini` connection and the same endpoint as `gemini.image.generate`. The images of one edit are larger than an
invocation body may be (64 KiB), so each is staged first and the call names them.

**Staging.** `POST /v1/gemini/references?connection_id=<id>&sha256=<64 lowercase hex>` with the raw PNG bytes as the
body and `Content-Type: image/png`, authenticated as any agent call, under a grant on that connection that includes
`gemini.image.edit`.

- The bytes must begin with the PNG signature (`89504e470d0a1a0a`), their SHA-256 must equal `sha256`, and they may be
  at most 524,288 bytes. Otherwise: 413 when too large, 415 for another content type, 422 for anything else; a grant
  without the operation or on another connection is refused with 403.
- The request must declare its length in `Content-Length`. Before the body is read, a request without a valid bearer is
  refused with 401, and one without `Content-Length` (a chunked upload) or declaring more than 524,288 bytes with 413.
- The answer is 201 `{reference_id, sha256, bytes, expires_at}`. The image is kept sealed, for this grant and connection
  only, for one hour. The same grant staging the same bytes again while that reference has not expired is answered
  201 with the existing reference, unchanged: the same `reference_id` and its original `expires_at`. Restaging does not
  extend the hour; once it is over, staging the bytes again makes a new reference.
- A grant may hold at most 32 unexpired references; one more is refused with 409. References count toward no other
  limit (not the artifact limit).
- A reference has expired from the moment its `expires_at` is reached (an expiry equal to the time a request is handled
  counts as expired). That time is read once per request, and the same boundary decides deletion, reuse on restaging
  and use in an edit.
- Expired references are deleted from the store when a broker starts, on a one-minute timer while it serves, and when a
  reference is staged or an edit call is checked. An expired reference cannot be used even before it is deleted. A
  broker that hands the vault over stops its timer; its successor deletes what has expired when it starts.

**Invoking.** `POST /v1/operations/gemini.image.edit:invoke` with these arguments and no others:

- `model`: required, `gemini-3.1-flash-image`.
- `prompt`: required text, not blank, of at most 4000 characters, with no hidden characters (as for
  `gemini.image.generate`).
- `references`: required, 1 to 8 entries `{reference_id, sha256}`, each naming a different reference and a different
  image. Their order is the order the images are given to the model.
- `image_size`: optional, `1K` (the default) or `2K`.
- `aspect_ratio`: optional, the same list as for `gemini.image.generate`.

Malformed arguments, too many or repeated references and any other image size are refused with 422. Each reference
must have been staged by the same grant on the same connection and not have expired; otherwise the call is refused with
403 `Reference unavailable`, whichever of these it is. A `sha256` that is not the staged image's is refused with 422.
These checks are made before approval is asked for and made again when the approved call is repeated, so a reference
that expires while the owner decides must be staged again (a new idempotency key is then needed, since the reference
changes the request).

**Approval.** Each call needs the owner's approval, as for `gemini.image.generate`. The owner sees the model, the prompt,
the image size, the ratio if given, and for each reference its position, SHA-256 and size in bytes. The approval
covers those digests: the images sent are the staged bytes, checked against them again when the call is made.

**Request.** The connector sends `contents: [{role: 'user', parts: [{text: prompt}, {inlineData: {mimeType:
'image/png', data: <base64>}}, ...]}]`, the images in the order given, and `generationConfig: {responseModalities:
['IMAGE'], imageConfig: {imageSize, aspectRatio}}` (`aspectRatio` only when given). The key travels only in the
`x-goog-api-key` header. The answer is handled exactly as for `gemini.image.generate`: the same caps and checks, one
artifact fetched from `GET /v1/artifacts/{id}`, the same artifact limit (409 before the provider is called when it is
already reached), and the same check of the connection before the image is stored.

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

A requester names the target in `POST /v1/ssh/requests` by its purpose name (`"target": "deploy-profrod-site"`) or by its
id (`"target_id"`), never both. A name is unique in its workspace and is never a UUID. Under one idempotency key the two
forms are one request, because the request is keyed on the target found. `GET /v1/ssh/targets` lists, by name, the active
targets that list the calling grant: `id`, `name`, `gate`, `lease_max` (seconds, within its kind's cap) and `login_max`,
and nothing about their hosts, sources or other grants. A name the grant is not listed on answers 404, as an unknown one.

| code | status | meaning |
| --- | --- | --- |
| `ssh_grant_unbound` | 403 | The grant is not bound to an enrolled host. |
| `ssh_host_unavailable` | 503 | The keeper has not polled for 60 seconds, or the target holds as many leases as it may. |
| `ssh_host_not_ready` | 409 | The lease is approved but the keeper has not reported it ready. |
| `ssh_lease_invalid` | 409 | The call does not fit the lease's state: a second issue, or a keeper report out of order. |
| `ssh_lease_ended` | 410 | The lease has ended, or is ending. |
| `ssh_request_changed_under_key` | 409 | The idempotency key was used for a different request. |
| `ssh_requests_open_limit` | 429 | The grant already has three open requests. |
| `ssh_passkey_required` | 403 | The owner has no passkey enrolled, so nothing can be approved and no standing allowance set. |
| `ssh_request_changed` | 409 | The digest shown to the owner is not the digest of the stored request. |
| `ssh_request_denied` | 403 | The owner denied the request. |
| `ssh_request_expired` | 410 | Nobody decided within 600 seconds. |
| `ssh_request_not_approved` | 409 | The request is still waiting for the owner. |
| `ssh_target_changed` | 409 | The target was edited or retired after the request was made, or an edit would move leases that are still on the host. |
| `ssh_target_invalid` | 422 | The target's source prefixes or keeper host are not acceptable, its `lease_max` is past its kind's cap, or an allowance is asked for on a target that is not a gate target or for a grant it does not list. |
| `ssh_public_key_invalid` | 422 | Expected exactly one `ssh-ed25519` public key. |
| `ssh_sequence_exhausted` | 409 | The target's list numbers are used up until the owner replaces its list key. |
| `ssh_lifetime_invalid` | 422 | A lease or login time outside what the target allows. A lease is at least 300 seconds, so that it outlasts the host's two minutes to make the user and leaves room to issue; a login window is at least 60 seconds and no longer than the lease. |
| `ssh_cleanup_unverified` | 409 | The owner tried to clear an unclean lease before the keeper reported it removed with every count zero. |

### Lifecycle rules the cases rely on

- **The list.** `poll` takes `{seen}`, the number of the list the keeper last took, and answers with a signed list, version 3: `{v, host, sequence, issued, wanted, cleanup}`. `wanted`
  holds the leases the host should hold, each `{lease, user, end, bytes, files}`: `bytes` and `files` are the lease
  user's disk quota, fixed when the lease was asked for (see Gate targets). A keeper reads only its own version and a
  version 2 keeper refuses this list whole, so the broker and its keepers are upgraded together (`keeper/README.md`,
  "Moving to list version 3"). `cleanup` names, as `{lease, user}`, every lease the
  host may still hold and no longer should (announced, not verified gone: ending, failed, expired or unclean), so that a
  keeper reports each one whether or not it ever recorded it. A draining target's list has an empty `wanted` and its
  `cleanup`. The sequence only rises: it is more than the last the broker gave, more than `seen`, and at least the
  broker's clock in milliseconds. So a broker restored from an older copy, even onto a clock that is behind, numbers its
  next list past what its keeper took, while the keeper never reads an older list again. No list number is above
  4503599627370496 (2^52): a `seen` above it is refused as invalid, and when the next number would pass it the poll is
  refused (`ssh_sequence_exhausted`). Numbers run that high only if one was claimed; the owner then replaces the target's
  list key (`POST /admin/ssh/targets/{id}/list-key`), which starts the count again under a key no earlier list was signed
  with, and pins the new key on the host.
- **Reports.** `{lease_id, state, counts}`, with `state` `ready`, `failed`, `removed`, `unclean` or `enforced`.
  `enforced` carries `end` (seconds): the keeper enforces that end or an earlier one; it may not be later than the end at
  approval (`ssh_lifetime_invalid`), and only moves earlier. A `removed` for a lease still live and not past its end is
  refused, except with `reason: "host_restarted"`, the `boot` that removed it, and a verified removal: a restart ends
  every lease. A removal is verified only with counts for `accounts`, `processes`, `files`, `groups` and `ids`, every
  count given being zero; anything less closes nothing. The boot is recorded for correlation (`restart_boot`); it is
  the keeper's own word and proves nothing by itself. Repeating a report changes nothing.
- **An earlier end.** The owner may `POST /admin/ssh/requests/{id}/shorten` `{end}` for a live lease, with a time in the
  future earlier than the present end (a later one is refused, `ssh_lifetime_invalid`). The broker issues no certificate
  past it from that moment; the keeper reads it in the list, enforces it and confirms with `enforced`. Until then the
  request shows it as `requested_end`; what the host is known to enforce is `enforced_end`.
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
  verified (as above), the owner may `POST /admin/ssh/leases/{id}/clear`: the lease becomes
  `cleared`, no longer counts, and the audit trail records `SSH unclean lease cleared by owner`.
- **Gate targets.** A target is a gate target when the owner sets `gate: true`. A gate target's leases may last up to
  three hours (`lease_max` at most 10800, its default) and get a gate's quota by default (12 GiB and 1,500,000 files);
  any other target's leases last at most one hour (`lease_max` at most 3600, its default) with 1 GiB and 100,000 files.
  The owner may set `quota_bytes` (256 MiB to 64 GiB) and `quota_files` (10,000 to 10,000,000) on either kind; a real
  gate's measured peak sets the numbers. The quota is copied into the request's intent when it is asked for, so the owner
  approves it and a later edit applies only to new leases. A target set up before gate targets existed is an ordinary
  one: its requests are held to one hour whatever its stored `lease_max`.
- **Standing allowances.** On a gate target the owner may `POST /admin/ssh/targets/{id}/allowances`
  `{grant_id, daily}` (1 to 50; a passkey is required, `ssh_passkey_required`) for a grant the target lists. Up to
  `daily` requests a day (UTC) from that grant are approved as they are made, with every check an owner's approval makes,
  in the same transaction; each is logged `SSH standing approval consumed` and shows `approved_by: "standing_allowance"`.
  Past the number, each request waits for a tap again. A request repeated under its idempotency key uses nothing more.
  `DELETE /admin/ssh/targets/{id}/allowances/{grant_id}` removes one; turning the target into an ordinary one, dropping
  the grant from it, or retiring it removes them too, and so does an edit that changes the terms its leases run under
  (`keeper_host`, `sources`, `lease_max`, `quota_bytes` or `quota_files`): the owner sets it again for the new terms.
  An edit logs each it removes as `SSH standing allowance removed`. The target's view lists each with `used_today`.
- **Withdrawal and timeout.** A request the requester ends before anyone decided ends as `expired`, the same state as a
  request nobody decided on within 600 seconds. The audit trail tells them apart: `SSH request withdrawn` against
  `SSH request expired undecided`.

### An earlier build's database

The lease tables are unreleased. A database made by an earlier build should be empty or drained before this one opens
it. If it is not, and it was made by a build from before the `announced` column, the migration treats every lease that
was ever approved as announced, so that none is closed without the keeper's report; leases that were already `ending`,
`failed`, `expired` or `unclean` then keep their places until a verified removal is reported. A database from a build
that already had the column keeps the values that build wrote: nothing is backfilled, so drain it before upgrading.

## Request digest

An answer from `POST /v1/operations/{operation_id}:invoke` that carries `receipt.request_digest` gives `sha256:`
followed by 64 lower-case hexadecimal digits: SHA-256 over the UTF-8 bytes of the canonical text of this list of four,

```
[operation_id, arguments, expect or null, connector_revision or null]
```

- `operation_id` is taken without surrounding white space. `connection_id` and `idempotency_key` are not covered.
- An omitted `expect` or `connector_revision` and an explicit null `connector_revision` are both `null`. An empty
  `connector_revision` is `""`, which is different.
- The values are the ones read from the request's JSON, not its bytes. Of a repeated member name the last counts. A
  request with a member named `__proto__`, or a `constructor` member holding `prototype`, is refused before any digest.

The canonical text has no white space between tokens.

- Lists keep their order. `true`, `false` and `null` are written as such.
- An object's members are written in this order, at every depth: first the names that are array indexes (`0`, or digits
  without a leading zero, up to 4294967294) by numeric value; then all other names by their UTF-16 code units, compared
  as unsigned numbers. Nothing is normalized. A character beyond U+FFFF therefore sorts by its surrogates, before
  U+E000.
- In a string, and in a member name, `"` and `\` are escaped with a backslash; U+0008, U+0009, U+000A, U+000C and
  U+000D are `\b`, `\t`, `\n`, `\f` and `\r`; every other character below U+0020, and every unpaired surrogate, is `\u`
  and four lower-case hexadecimal digits. All other characters stand for themselves, `/`, `<`, `>`, `&`, U+007F, U+2028
  and U+2029 included.
- A number is read as IEEE 754 binary64 and written as ECMAScript writes it: the shortest digits that read back as the
  same value; plain notation from 1e-6 up to but not including 1e21, otherwise `d.ddde+n` or `d.ddde-n`; negative zero
  is `0`. Digits beyond binary64's precision are lost, so such requests share a digest with the value they are read as. A caller
  that needs exact large numbers sends them as strings. A number too large for binary64, such as `1e400`, is not
  digested: see below.

[`request-digest.json`](request-digest.json) holds cases: `request` is the text of a request body, `canonical` the text
digested and `request_digest` the result. An implementation must produce both from `request`.

A request body the server parses as JSON that holds a number too large for binary64 (`1e400`, `-1e400`), at any depth,
in an object or a list, is refused with 400 before authentication, approval, digest or dispatch. It would otherwise be
read as an infinite value and digested as `null`. The refusal has no code. The GitHub door routes read their body as
text instead; there such a number fails the operation's schema and is answered 422, as in
[GitHub door admission](#github-door-admission).

## GitHub door admission

The routes `POST /v1/operations/{operation_id}:invoke` for the `github.` operations that carry a door's request, and
`GET /v1/github/receipts` and `GET /v1/github/topology`, first decide whether to admit a request. A request that is
admitted is answered `503` with `{"code":"unavailable","reason":"not_enrolled"}`, because no door is enrolled in this
release. [`github-admission.json`](github-admission.json) holds the cases for what comes before that answer. They are
those of a caller already authenticated for a workspace; authentication is not part of them.

A case has `name`, `paused` (the workspace's admission is stopped; default false), `request` and `expect`
(`status` and `body`, compared whole). A request has `method`, `path`, `headers` and a body: `text` (sent as it is),
or `json` (sent as JSON text without white space, in UTF-8, non-ASCII characters as themselves). `fill` replaces
values in `json` before sending: `char` repeated `count` times, or `base64_of` a character repeated `bytes` times,
encoded with padding.

In this order:

1. Without `github-keymaster` among the comma-separated, trimmed `OpenPassword-Capabilities` names: 422, `invalid_request`,
   `capability_missing`.
2. For a POST other than `github.git.reconcile` and `github.intent.resolve`, with admission stopped: 403, `stopped`,
   control `admission`, scope `organization`. A GET is not stopped.
3. A POST body is read as JSON without comments. A repeated member name at any depth, or text that is not JSON, is 422
   `body_invalid`, as are an `operation_id` that differs from the path's, a body or `arguments` that does not match
   the closed schema of the operation, and `state` in `github.pr.update` without the `github-pr-provider` capability.
   An `on_behalf_of` that is not a principal, and a `door_request_id` that is not 8 to 128 letters, digits and `._:-`,
   are 422 with the reasons `on_behalf_of_invalid` and `door_request_id_invalid`, in that order of checking.
4. After the schemas: a title over 1,024 bytes, a body over 49,152 bytes, a message over 65,536 bytes or a change whose
   content decodes to more than 1,048,576 bytes is 413 `request_too_large`. A title of more than 256 characters (code
   points) is 422 `body_invalid`.
5. A GET carries the principal in `OpenPassword-On-Behalf-Of`: the base64url, without padding, of the principal as
   JSON without white space and with member names sorted at every depth. Any other spelling is 422 `on_behalf_of_invalid`.

The request-size limit of the HTTP server (64 KiB, 8 MiB for `github.git.publish`) applies before any of this and is not
part of the cases.

## Approval status

`GET /v1/approvals` authenticates as `GET /v1/connections` does, host proof included, and answers a list of the
requests the calling grant itself made that waited for a person. Each line has `approval_id` (the `execution_id` of the
invocation), `state`, `operation_id`, `connection_id`, `idempotency_key`, `decided_at` (a time, or null) and `line`, one
plain sentence. It carries no preview, digest, account or payload. Newest request first, at most 50. `?key=` (1 to 200
characters) answers only the request made under that idempotency key; any other query parameter is refused (422).

| state | meaning |
| --- | --- |
| `waiting` | Not decided. `decided_at` is null. |
| `approved` | Approved and not yet run. Invoke again with the same key. |
| `declined` | Declined. It will not run. |
| `running` | Approved and running now. No result is recorded yet; invoke again with the same key later. Until the run finishes, an invoke with that key answers status `ambiguous` with no receipt. |
| `executed` | Approved and finished, whatever the outcome. Invoke again with the same key for the recorded result. When the provider did not confirm the effect, that result has status `ambiguous`. |

Approvals do not expire. Not listed: runs consumed by a standing draft approval, an undecided or unused request from an
earlier connection revision (it can no longer run), and a request withdrawn without being declined.

## YouTube playlists and video details

Operations `youtube.videos.list`, `youtube.playlists.list`, `youtube.playlists.create`, `youtube.playlist_items.insert` and `youtube.videos.update` run through the Google connection like other fixed operations, with the connection's grant and the request-bound approval.

- `youtube.videos.update` edits details only: `part` is `snippet`, and the snippet states `title`, `description`, `categoryId` and `tags` in full. The provider replaces what it is given, so read the video first (`youtube.videos.list`) and send back every field you mean to keep; a partial snippet is refused. The snippet also replaces `defaultLanguage`, which is not among the required fields: if the video has one, send it back with the others, or the update clears it. It cannot change visibility.
- `youtube.playlists.create` makes a private playlist (`part` is `snippet,status`, `privacyStatus` is `private`).
- `youtube.playlist_items.insert` adds only to playlists the owner listed on the connection as `playlist:<id>`; any other playlist is refused as outside the connection. A listed playlist must also be private when the video is added: the broker reads the playlist's status with the connection's credential just before the insert, and nothing is sent to a public or unlisted one (a video in a public playlist is discoverable whatever its own setting). The privacy it acts on is the value observed at that read; the grant, dispatch policy and connection revision are checked again right after it and before the write, but the playlist can still change in between, so keep listed playlists private.
- Making a video or playlist public is not offered here.

## Calls with a stored key

A stored secret connection (`stored_secret`) holds one key for a service OpenPassword has no fixed routes for. The
operation `stored_secret.call` lets an agent call that service through the broker, which adds the key to one header; the
agent never receives the key.

- The connection's owner (or the member who manages it) first sets a call policy with
  `PUT /admin/connections/{id}/call-policy` and removes it with `DELETE` on the same path. Both need a passkey
  approval, and are refused (403) for a profile that has not enrolled a passkey. The body is
  `{"origin","header","prefix","methods","paths","headers","max_request_bytes","max_response_bytes","opaque_writes"}`: `origin` is
  `https://host` (or `https://host:port`) with no path, user or password, and an address written as the host must be
  public (422 otherwise); `header` is the header the key goes in, such as
  `Authorization` or `xi-api-key` (not a content, transport or cookie header); `prefix` is optional text put before the
  key, such as `Bearer `; `methods` is a subset of `GET`, `POST`, `PUT`, `PATCH`, `DELETE`; `paths` is 1 to 20 path
  prefixes starting with `/`, kept in the normal form described below; `headers` is up to 20 lower-case `x-` header names
  a caller may send (none by default), never the key's header or one that names a method, an override or forwarding; `max_request_bytes` defaults to 1 MiB (at most 10 MiB) and `max_response_bytes` to
  10 MiB (at most 50 MiB); `opaque_writes` (default `false`) is described below. Any other field is refused (422). Setting or removing a policy raises the connection's
  revision, so a call prepared or approved under the earlier policy is refused as `connection_binding_changed` (400).
- Without a policy, `stored_secret.call` is refused with 409 before anything is recorded.
- `POST /v1/operations/stored_secret.call:invoke` must state `Content-Length` (411 otherwise, before any body is read).
  A body over 64 KiB is read only when the headers alone show a live grant that names `stored_secret.call` on a stored
  secret with a call policy, whose issuer may still use the connection (401 otherwise), that is within its request rate
  (429 otherwise, the request counted once) and that is not bound to an enrolled host, and the stated length is at most
  `max_request_bytes` × 4/3 plus 64 KiB; otherwise it is refused with 413 before the body is read. A host-bound grant's
  proof covers the body, so it cannot be checked first: such a grant, and any grant in a workspace that requires host
  binding, sends at most 64 KiB here. Every other operation keeps the 64 KiB limit. The grant is then checked in full,
  host proof included, as for any call.
- `arguments` is `{"method","path","query","headers","body"}` or with `body_base64` in place of `body` (one body at
  most, none for `GET`). `method` must be in the policy. `path` is first put in one normal form: an encoded letter,
  digit, `-`, `_` or `~` is decoded (`/v1/%74ext/x` becomes `/v1/text/x`); an encoded dot, slash, backslash, percent,
  control character or other reserved character (`%2E`, `%2F`, `%5C`, `%25`, `%00`–`%1F`, `%3A`, …) is refused; any
  other encoding is kept, in upper case. The normal form may hold no `..` or `.` segment, no `//`, no backslash and no
  query or fragment, and must start with one of the policy's prefixes at a segment boundary, compared case-sensitively
  (`/v1/text` admits `/v1/text/abc`, not `/v1/text-admin` or `/V1/text/abc`). That normal form is what the approval
  shows and what is sent. The query goes in `query`, a map of strings with printable ASCII names. `headers` may name
  only `content-type`, `accept`, `accept-language` and the `x-` headers the policy lists; the key's header is always
  refused. The body must fit `max_request_bytes`.
  Anything else is refused as invalid arguments (422) before the service is called.
- At the moment of sending, the broker resolves the origin's host itself and refuses the call if any address it gives is
  not public: loopback, private (10/8, 172.16/12, 192.168/16, fc00::/7), shared (100.64/10), link-local (169.254/16,
  fe80::/10), unspecified, multicast or reserved, in IPv4, IPv6 or an IPv6 form carrying IPv4, or an address the broker
  listens on. The connection then goes to the address it checked, with the TLS name and certificate of the host. A
  refused destination is never contacted: the outcome is `failed_safe` with `DESTINATION_REFUSED`, for a write too. Hosts
  the operator lists in `OPENPASSWORD_SECRET_CALL_PRIVATE_HOSTS` when the broker starts may resolve to private addresses,
  never to one the broker listens on (or, when it listens on every address, to any address of its machine).
- After the lookup and immediately before the request is handed over, the grant (still active and naming the
  operation), dispatch stops, the connection (still active, same revision) and the call policy are read again. A change
  refuses the call unsent: `failed_safe` with `GRANT_CHANGED`, `DISPATCH_PAUSED` or `CONNECTION_CHANGED`.
- The broker sends to `origin` + `path` and never follows a redirect: a 3xx answer is refused. The answer is read under
  `max_response_bytes` and refused whole if larger. An answer that contains the key literally is refused; an echo that is
  encoded, split or otherwise transformed cannot be detected, so the service must be trusted with the key.
- A confirmed call answers `result: {"status","headers","body_base64","body_bytes","body_sha256"}`, whatever the
  service's status; `headers` holds only `content-type`, `content-length`, `retry-after`, `x-request-id` and
  `request-id`. The body is not kept: a repeat of the call with the same idempotency key answers with the same result
  without `body_base64`.
- A `GET` is a read and runs at once. Any other method needs the owner's approval for that exact request, like other
  operations that act on an account. The approval shows the method, origin and path, and then the query and header
  values and the body exactly as they are sent, never reformatted, for as much as fits in 16 KiB together (names
  included). A value or body that does not fit, or that is not UTF-8 text free of control characters other than tab and
  line breaks and of characters that reorder text, is shown only as `{"bytes","sha256"}`; the body's size and sha256 are
  always shown. A write with anything not shown is refused (422) unless the policy sets `opaque_writes: true`; with it
  the owner approves such a write seeing only the size and digest of what is not shown. Query names are printable ASCII.
  The key is never part of the approval. `GET /v1/capabilities` lists the operation with
  `approval: "exact_unless_get"` and the connection's `call_policy`.

## Revealing a stored key to a computer

For a program that must hold a key itself (an SDK that signs its own requests, a sign-in library), `stored_secret.reveal`
hands the key to one enrolled computer. It is the exception to the call route above: a revealed key is outside the
broker from then on, so it is off until the owner allows it, needs the owner each time unless the owner gave the grant a
daily allowance, and cannot be taken back; after revoking a grant or a computer, rotate the key at the service.

- The owner allows it per connection with `PUT /admin/connections/{id}/reveal` and `{"allowed": true}` (no other field;
  422 otherwise) and turns it off with `DELETE` on the same path (404 if it was off). Both need a passkey approval and are
  refused (403) for a profile that has not enrolled one. Each change raises the connection's revision, so a reveal
  prepared or approved under the earlier setting is refused as `connection_binding_changed`.
- A grant that names `stored_secret.reveal` may not also name `stored_secret.call` (422). It must be bound to an enrolled
  computer: without that computer's proof, or with a revoked computer, the call is refused (403) in every workspace,
  including one with no computers. A connection whose owner has not allowed reveals answers 409.
- `POST /v1/operations/stored_secret.reveal:invoke` takes `arguments` `{}`. Every reveal is a write in the approval
  sense: it answers `approval_required`, and the owner sees the connection and the computer, never the key. A grant given
  a `draft_limit` at creation (owner and passkey) sends that many reveals a day without asking, each recorded as an
  event; the next waits. There is no allowance unless the owner sets one, and a bundle line may not ask for one: the
  owner sets it on the access itself.
- The approved call answers `{"status":"confirmed","result":{"secret","fingerprint"}}` with `Cache-Control: no-store`.
  `fingerprint` is the first 12 hexadecimal characters of the key's SHA-256. The stored record holds the fingerprint
  only, so a repeat with the same `idempotency_key` answers the fingerprint, never the key. The key is in no event, run
  record, approval view or log of the broker. What allowed the reveal is read again just before the key is read out.
- `openpassword secret exec --env NAME=PROFILE [--env ...] -- COMMAND [ARGS...]` reveals each key with the profile's
  grant (one grant per key) and starts COMMAND with `NAME` set in its environment only: nothing is written to disk or
  printed, and no key is in COMMAND's arguments. A `NAME` already set, a name twice, and names that change how programs
  are found or loaded (`PATH`, `LD_*`, `DYLD_*`, `NODE_OPTIONS`, `OPENPASSWORD_*` and similar) are refused before anything
  is asked. If a reveal is refused or fails, COMMAND is not started. While the owner has not answered, the command asks
  again with the same key every 2 seconds for `OPENPASSWORD_SECRET_WAIT` seconds (0 to 3600, default 120), then exits 75
  without starting COMMAND. An approval is for the run that asked: after a late approval, run the command again, which
  asks again. Signals go to COMMAND and the CLI exits with its status. The MCP tools do not offer a reveal, so a key is
  never returned into a model's context.
- The key is in COMMAND's memory and environment; another process of the same account may read it. Run COMMAND under an
  account of its own.

## Connector reads

Connector cases use the normal operation route with a fresh connection and a scoped grant. They never contact a live provider. A driver can implement two additional requests.

| op | fields | result |
| --- | --- | --- |
| `connector_setup` | `setup` with grant `operations` and either `allowed_chat_ids` or Twilio `account_id`, `configured_sender` (or several `configured_senders`), listed `templates` and fixed `now`; optional grant `send_limit` | |
| `connector_clock` | `now` | moves the fixture clock, for example across a UTC midnight |
| `connector_call` | `operation`, `arguments`, queued `provider_responses`, optional invocation `key`, optional `approve` | `status`, `outcome`, `approval_required`, `result`, `refusal`, `replayed`, `provider_requests` |

The driver queues synthetic provider responses in order and fails if responses are left unused. Provider request expectations describe the HTTP method, path and parameters, and a send's `form` fields. With `approve`, a call that asks for approval is approved by the owner and asked again under the same key. `outcome` is the invocation's final status and `approval_required` says whether the first answer asked for approval. Telegram uses the final action component so the credential never appears in case output. The case transport withholds credentials from all observations.

Telegram's bounded update operation uses the connection's resource list as the set of allowed numeric chat IDs. Its provider POST does not carry an offset and never drains the queue. A truncated provider window or a detected reset cursor returns a refusal. Use a dedicated bot for this workflow. Offset-based consumers of the same bot, including the provider-style polling action, can remove updates before the bounded read sees them. A returned page cannot prove that another consumer did not already drain the queue. The selected page includes only the approved chat IDs and is bounded by count and bytes.

Directional WhatsApp reads require one configured sender in the connection's resource list. Inbound list is bounded to a 15-minute window, includes the cursor second and refuses an incomplete provider window. Inbound get can reread an older message only to that configured sender. Outbound reads only project messages from the configured sender and expose a body digest. Incomplete outbound lists set `complete` to false.

When an inbound page is incomplete, its cursor also carries the message IDs delivered at its last second in `seen_sids`. Pass the full cursor back to continue. That second is read again and only IDs already delivered at that second are skipped. A late message in the same second can therefore appear even if its ID sorts earlier. A complete page returns the two-field polling cursor so the next poll overlaps its last second. An inbound cursor older than the 15-minute window is refused with `inbound_cursor_expired`, so callers can recognize that the gap cannot be read. Provider pagination ends on a null next-page URI. Malformed pagination metadata refuses the read.

## WhatsApp template sends

`twilio.messages.send_template` sends an approved WhatsApp template from the connection's one configured sender. Each send asks the owner for approval. The approval shows the sender, the recipient, the template (by the name the owner gave it, with its SID) and every variable.

- **Request.** `to` matches `whatsapp:+` and 7 to 15 digits. `content_sid` is `HX` and 32 lowercase hex digits. `variables` is optional, with at most 10 names of 1 to 40 letters, digits or underscores. Each value is text of at most 200 characters with no hidden characters. Any other field, including a sender, is refused, and the request is limited to 8 KiB. Refusals are the fixed word `twilio_request_invalid`.
- **Sender.** The connection's resource list must hold exactly one `whatsapp:` number, which becomes `From`. Otherwise the request is refused with `twilio_resource_unavailable`.
- **Templates.** Only templates the owner listed on the connection are sent. Each is listed as `template:` and its content SID in lower case, optionally followed by `=` and a name of at most 80 characters with no hidden characters, which the approval shows. Any other `content_sid` is refused with `twilio_template_not_allowed`, and so is a listing that does not follow this form.
- **Wire.** One form POST to the account's `Messages.json` with `From`, `To` and `ContentSid`. `ContentVariables` is added only when variables are present, as JSON with sorted names.
- **Daily cap.** The grant's `send_limit` caps WhatsApp sends per day, and template and freeform (`twilio.messages.send`) sends share it. A template send on a grant without a cap, or with a cap of zero, is refused before approval with `twilio_send_cap_zero`. The cap counts attempts. Each send is counted just before the provider is called, against the current UTC day, and is not given back if the provider refuses it or its outcome is unknown. The count survives a restart. When today's cap is used up, a new send is refused with `twilio_daily_cap_exhausted` before anyone is asked to approve it. A send approved while the cap still had room is checked again just before it goes out, and refused the same way if other sends used the cap meanwhile. Nothing then reaches the provider. The console asks for the limit when a grant includes a WhatsApp send, and requires it for template sends. A freeform send on a grant without a cap is not counted.
- **Outcome.** An answer with a message `sid` (`SM`, or `MM` for a message with media, and 32 hex digits in either case) and a short lowercase `status` is confirmed. The result holds `message_sid`, `status` and `confirmation_digest`, the SHA-256 of the canonical `{"message_sid": …}`. A clear provider refusal is `failed_safe` with `twilio_request_refused` or `twilio_credential_refused`. A provider error or an unreadable answer after the call is `ambiguous`: the message may have been sent. That outcome is kept under its invocation key, and asking again under that key returns it without sending. A new key is a new send. Reconcile an ambiguous send by hand, for example with `twilio.outbound_list`, before sending it again.


## Native migration coverage

Run `make native-conformance` after setup for the explicit seven-case subset. The
Rust driver refuses unimplemented operations. Only cases with a switch exercise
the second process. The envelope case creates a synthetic format record, writes
one sealed UTF-8 JSON value, switches, and reads it with the other codec.
`seal_fixture` takes `text` already in JSON.stringify form. `read_fixture` returns
that text. Both drivers use the same fixture-only 32-byte key filled with byte 37
and context `fixture`. Never point either driver at an installation.

The second storage fixture writes an encrypted field at version 1 and reads the
inherited document at version 2. Its context is `fixture/fields/1`. A switch
closes the writer, checkpoints the SQLite WAL and starts the reader. The three
parser cases run once per driver. Use `make envelope-differential` for byte
interoperability over a generated corpus. This does not test native JSON mutation.

## Owner approval preview

The console reads `version` and the effective `category` from each item in
`GET /admin/secret-access`. Send them as `expected_version` and `expected_category`
on request approval, standing rule creation and release rule configuration.
The item ID is in the request body or the release rule path. A stale preview
returns 409. Ask the owner to review again. Never silently retry with newer fields.
Changing the username, primary value, secret fields or category ends active
personal key access and removes standing rules. Restores always do so. Edits
to title, tags and public fields preserve access and still advance the version.
The signing-document flag in item_derived_state is a listing optimization.
The broker opens the selected value again inside the approval transaction.

### Paging the approval picker

An authenticated owner can use these GET views of `/admin/secret-access`.

- `?view=items&prefix=abc&after=id` returns up to 50 items, a nullable `next` item ID and a `tag`. Omit the optional prefix and cursor for the first page. The prefix is literal, with SQLite's default ASCII case folding. The order is title (NOCASE), then ID. A missing or foreign cursor returns 409. Restart after concurrent edits if a stable traversal matters.
- `?view=detail&item=id` returns the selected item's preview in the items array along with requests and rules.
- `?view=queue` returns the recent requests, rules and only the titles, IDs and bindings of restricted items. It has a separate tag that expires at the next visible request deadline.
- The default combined view now returns only the first item page and `next`. Consumers that used the full item array must follow pages. Deploy the updated UI alongside the broker.

Return the exact tag for that view and query as `If-None-Match` to reuse the last successful result on 304. Tags convey no authority. Never reuse them across owner sessions. A tag changes on restart. The picker is a live view and a rename may move an item between pages. The approval write still validates the exact selection.

### Category filtering

Use `view=items&category=database` to search the tenant by effective category before taking a page. The response includes the vocabulary in `categories`. Omit category for all items. Keep the same category and prefix while following `next`. Changing either starts a new traversal.

On legacy databases a response may carry `indexing: true`. It is intermediate, has no ETag and advances no cursor. Repeat the same request while the picker is visible. A single call resolves at most 64 unknowns. Stop retrying on an error. The ordinary unfiltered page still resolves at most 50. Discard a previous selection when its version or effective category changes.
