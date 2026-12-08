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
| `call` | `cookie`, `method`, `path`, `body`, `key`, `headers` (all but `method` and `path` optional) | `status`, `code`, `replayed`, `release_named` (the `OpenPassword-Release` header is present and is `X.Y.Z`, optionally with `+` and 12 hex digits), `body` |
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
| `foreign_socket` | | hands a broker a socket away from the loopback address while a caller waits on it. `refused`: the broker's error code. `answered`: the caller received anything. `exit`: the exit status |

A reply is `{"ok": true, "result": ...}` or `{"ok": false, "message": TEXT}`; the second always fails the case.

## Case files

`cases/NAME.json` holds `steps`. A step is a driver request with, optionally, `expect` (fields of the result, compared
with their JSON type), `counts` (lengths of lists in the result) and `save` (name a field, used later as `"$name"`).
A string that is `"$name"` becomes the saved value; `${name}` inside a longer string inserts it. A numeric part of a field
name picks from a list.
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

## YouTube playlists and video details

Operations `youtube.videos.list`, `youtube.playlists.list`, `youtube.playlists.create`, `youtube.playlist_items.insert` and `youtube.videos.update` run through the Google connection like other fixed operations, with the connection's grant and the request-bound approval.

- `youtube.videos.update` edits details only: `part` is `snippet`, and the snippet states `title`, `description`, `categoryId` and `tags` in full. The provider replaces what it is given, so read the video first (`youtube.videos.list`) and send back every field you mean to keep; a partial snippet is refused. The snippet also replaces `defaultLanguage`, which is not among the required fields: if the video has one, send it back with the others, or the update clears it. It cannot change visibility.
- `youtube.playlists.create` makes a private playlist (`part` is `snippet,status`, `privacyStatus` is `private`).
- `youtube.playlist_items.insert` adds only to playlists the owner listed on the connection as `playlist:<id>`; any other playlist is refused as outside the connection. A listed playlist must also be private when the video is added: the broker reads the playlist's status with the connection's credential just before the insert, and nothing is sent to a public or unlisted one (a video in a public playlist is discoverable whatever its own setting). The privacy it acts on is the value observed at that read; the grant, dispatch policy and connection revision are checked again right after it and before the write, but the playlist can still change in between, so keep listed playlists private.
- Making a video or playlist public is not offered here.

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

