# Key deposits

A key deposit moves a service key from a file on an enrolled computer into OpenPassword without anyone pasting it. The computer sends the key; the owner sees only the service, the account name and ID, the computer's name and a fingerprint of the key, and adds it as a connection with a passkey approval. Until then nothing can use the key.

## Deposit a key

On a computer enrolled as a host (`openpassword host connect`) with its signing bridge running (`openpassword host serve`, `OPENPASSWORD_HOST_SOCKET` set):

```sh
openpassword key deposit google_gemini "Gemini images" example-project ./service.env GEMINI_API_KEY --wait
```

The arguments are the provider ID, the account name, the account email or ID, the env file and the variable name. The CLI reads that one variable from the file without running it: `NAME=value`, `export NAME=value` and a value in single or double quotes without escapes are accepted, and a variable set more than once is refused. The key is never printed or written anywhere. The CLI prints one line of JSON with `deposit_id`, `state`, `fingerprint`, `url` and `expires_at`. With `--wait` it then waits for the owner and prints the final `state` and `connection_id`; it exits non-zero if the deposit was refused or expired.

To pipe the key instead of naming a file, put `--stdin` in place of the file and variable: `printf '%s\n' "$KEY" | openpassword key deposit openai "Models" example-org --stdin`. The key must be the only line, and a terminal is not read.

`openpassword key fingerprint ./service.env GEMINI_API_KEY` prints only the fingerprint, to compare keys held in several files without sending any of them.

The fingerprint is the first 16 hexadecimal characters of the key's SHA-256. It tells keys apart; it cannot be turned back into the key.

## Approve it

The deposit appears in the console under **Approvals** as "Add a … key", and at the `url` the CLI printed. Compare the fingerprint with the one the computer printed, then press **Add connection** and confirm with your passkey. Adding a key needs a passkey even if your profile has none yet. The key becomes a connection owned by the organization. Agents can use it only through access you give, as for any other connection. **Refuse** discards it.

## Keys for services OpenPassword does not call

Use the provider ID `stored_secret` for a key of a service OpenPassword has no operations for. It is kept sealed as a connection with its account name and ID, so it no longer has to sit in files, but no grant can name it and no agent can use or read it. The account name says which service it belongs to.

## Limits

- Only the owner can approve or refuse. Adding a key always needs a passkey approval: an owner who has not added a passkey is refused until they do. Refusing needs the same approval as any other console change: a passkey approval once the owner has a passkey.
- A deposit is accepted for these provider IDs: `google_gemini`, `openai`, `openrouter`, `moonshot`, `nebius`, `kit`, `loops`, `hubspot`, `telegram`, `twilio`, `github_read`, `supabase`, `supabase_data`, and `stored_secret`, the custody-only exception above. Services that sign in through the browser, such as `google_workspace`, `notion` and the social networks, and a separate gateway's scoped token (`remote_gateway`) are refused and added from the console.
- A deposit lasts 24 hours. The sealed key is discarded when the deposit is approved or refused. After expiry it is discarded within a minute while the broker runs, at the next start if the broker was stopped, and whenever the deposit is read. A broker handing over to a new release leaves this to the new one.
- The same key for the same service from the same computer is one deposit, however often it is sent with the same account name and ID. Sent under another name or ID while the first is waiting, it is refused: refuse the waiting one first.
- One computer may have at most 20 deposits waiting.
- A deposit from a computer that has since been removed cannot be approved.

## HTTP

`POST /v1/connections/deposits` with `{"provider","label","external_identity","secret"}`, signed by the enrolled host, answers with `id`, `state`, `fingerprint`, `url` and `expires_at`. `GET /v1/connections/deposits/{id}`, signed by the same host, answers with `state`, `fingerprint` and, once added, `connection_id`. See the [OpenAPI document](http-api.md).
