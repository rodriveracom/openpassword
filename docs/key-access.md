# Keys for agents

A program that must hold a key itself asks for it by name. The owner approves it once, or has allowed it in
advance, and the computer the program runs on receives it. Nothing is paired first.

For a key that OpenPassword can use on your behalf, prefer an [agent access](http-api.md): the program then never
holds the key.

## Once per computer and account

The computer is connected under **Settings → Computers**, and its bridge is running:

```sh
export OPENPASSWORD_BROKER=https://vault.example.com
export OPENPASSWORD_HOST_SOCKET=/path/to/host.sock   # the one `openpassword host serve` listens on
```

The owner needs a passkey on their profile: approving a key is refused without one.

## Ask for a key

In the environment of one command, and nowhere else:

```sh
openpassword secret exec --agent bench --secret OPENAI_API_KEY="OpenAI key" \
  --purpose "smoke run" -- make smoke
```

Or in a `.env` file under `ZEO_ROOT`, with an end time:

```sh
openpassword secret file --agent bench --secret OPENAI_API_KEY="OpenAI key" \
  --purpose "smoke run" --hours 8 --to state/bench/openai.env
```

- `--agent` names who is asking. Its key is made on first use and kept by the account that runs the command.
- `VARIABLE=NAME`: the variable to set, and what the agent calls the key. The owner picks the vault item when
  approving, so the agent cannot list items or learn which exist.
- The command waits up to `--wait` seconds (120) and exits 75 if the owner has not answered. Run it again after
  approving: it is the same request.
- `openpassword secret drop --agent bench` deletes the agent's files now.

## Ask for a login

```sh
openpassword secret exec --agent bench --login OPENREVIEW=openreview \
  --purpose "fetch reviews" -- python fetch.py
```

`--login PREFIX=NAME` sets `PREFIX_USERNAME` and `PREFIX_PASSWORD` from one vault item. It works with `secret file` too,
and beside `--secret`. **Approvals** says that the username is sent with the password, and only an item with a username
can be chosen. **Always allow** on a login request covers later login requests; a rule made for a key alone never sends a
username. A release signing key cannot be asked for this way. A server older than this refuses the request.

`--category KIND` (for `secret exec`, `file` and `sign`, repeatable) says which kinds of item may answer, such as
`api_credentials`. It applies to every name in the run. A broker takes it only with `OPENPASSWORD_TYPED_REQUESTS=1`
(off by default); otherwise the command stops and is never asked again without it.

## Approve

The request appears under **Approvals** without a reload, with the computer, the agent, its key fingerprint and its
purpose. Choose the vault item and how long, then **Approve**. Tick **Always allow** to let this agent get this name
from this computer without asking. A rule names the agent's key: another account using the same agent name waits for
you. Items in a Private vault cannot be sent, since the server cannot read them.

## Release signing keys

A key that signs releases can be held more tightly. Under **Approvals → Make a key a release signing key**, choose its
vault item and the one computer and agent that may ask for it (they must have asked for a key once, so that you have seen
their fingerprint). Setting and removing this needs a passkey. From then on, for that item:

- every use is approved: there is no **Always allow** and no standing rule;
- only that computer and agent key can be approved for it;
- an approval can be fetched once, within ten minutes, by `openpassword secret exec`. OpenPassword and its client never write it to a file; what the command that receives it
  does with it is that command's responsibility;
- asking again with another purpose is another request, so the purpose you read is the one you approved;
- the client prints who approved, and the request's id, for the signer's record.

Such an item cannot be used by an agent access, and only the owner can reveal or delete it in the console. These rules
do not change who can read the item on the server itself. A release older than these rules ignores them: before going
back to one, delete the item.

### Receipts and the `used` state

Once the one use of such an item is spent, its request reads `used`, not `expired`. The computer and agent key that asked
can read a receipt of it at any later time:

```sh
openpassword secret receipt --agent release --request 6f1c0d2e-....
```

It is JSON (`schema` `openpassword.release-receipt/1`): the request's `id`, `state`, `name`, `purpose`, `agent`,
`key_fingerprint`, `host` and `requested_at`, and `use`, which is `null` until the use is spent and then holds `action`
(`signed` or `delivered`), `sha256` (of the signed file, `null` for `delivered`), `approved_by`, `approved_at` and
`used_at`. It holds no key, delivered value or signature, and it is not itself signed.

A purpose that ends in ` sha256:` and a file's digest, as `secret sign` writes it, is a request of its own: asking for
another file replaces neither a waiting nor an approved one. Each waits up to a day and counts towards the computer's 20
waiting requests.

### A release signer

One approval per release, and the Ed25519 key never leaves OpenPassword. The item's value is exactly:

```json
{ "schema": "openpassword.release-signing/1",
  "ed25519_key": "<PKCS#8 PEM>",
  "deliver": { "apple_p12": "<base64>", "apple_p12_password": "...", "notary_key": "...",
               "notary_key_id": "...", "notary_issuer": "..." } }
```

Set its signing rules with **Release signer** ticked; a value in any other layout, or one whose `deliver` members contain
the key, is refused. Then the signer runs:

```sh
openpassword secret sign --agent release --secret "release signer" --purpose "0.6.0 client" \
  --in openpassword-cli.cjs --signature openpassword-cli.sig -- ./sign-and-notarize.sh
```

The file's SHA-256 is added to the purpose you approve, and OpenPassword signs only the file that has it. The one use
writes the signature and gives the command `APPLE_P12`, `APPLE_P12_PASSWORD`, `NOTARY_KEY`, `NOTARY_KEY_ID` and
`NOTARY_ISSUER` in its environment; what the command does with them is its responsibility. The file is signed before the
command runs, so nothing the command changes is covered. With `--receipt FILE` the request's id is written there before
the wait for the owner and the receipt after the use is tried, whether it succeeded or not; if the answer was lost, ask
again with `secret receipt`. The same file may be named again while it records no use. Give each run
that may overlap its own receipt file: a run does not write over another request's record, and stops if the file has
been taken. Writing is guarded by `FILE.lock`, which a run killed at that moment leaves behind. Running the same call again is the
same request while it waits or its approval is unused, so a lost answer to the asking itself creates no second one. A value in this layout is never sent whole and no agent access
can use it, even before its rules are set. The owner can still reveal it in the console.

## The file

Mode 0600, owned by the account that asked. It is refused under a git repository, through a symbolic link, in a
directory others can write to, or over a file this command did not write.

A background process (`openpassword secret keeper`, started by the first file) deletes it:

- at its end time, whether or not the server can be reached;
- within a few seconds of **Revoke**, or of removing the computer or the vault item;
- after five minutes of asking the server without an answer, since it could not learn of a revoke.

After a restart of the computer nothing watches the files until an `openpassword secret` command runs. To close that
gap, start `openpassword secret keeper` from a launchd agent or a systemd user unit; it ends by itself when there is
nothing to watch.

## What this does not protect

- **Programs run by the same operating system account** can read each other's files, environment and agent keys. Give
  an agent its own account if another must not read its keys.
- **A key that has been read cannot be taken back.** After revoking, change it at the service.
- Reading a delivered file is not recorded. Requests, approvals, deliveries, deletions and revokes are.

## Connecting computers without a click for each

For computers an operations team sets up. Make an Ed25519 key pair where only that team can read the private half, and
give the owner the public half as 43 base64url characters; the owner adds it once under **Settings → Computers → Fleet
enrollment keys** with a passkey, choosing how many computers it may connect and for how long.

```sh
openpassword host fleet request > request.json          # on the new computer, as the account that will serve
openpassword host fleet sign --fleet ID --key fleet.pem --request request.json > statement.json   # where the key is kept
openpassword host fleet enroll statement.json           # on the new computer
```

A statement connects one computer key to one server, within ten minutes by default. The fleet key can do nothing else.
A computer it connected has no agent access and matches no standing rule. Revoke the key to stop new connections, or
revoke it and remove its computers.

## Running in your login session (macOS)

[`deploy/macos/ac.zeo.openpassword.host-bridge.plist`](../deploy/macos/ac.zeo.openpassword.host-bridge.plist) runs the
bridge as your own LaunchAgent: it starts when you log in and is started again if it stops. Use this or the system daemons
below, not both. Copy it to `~/Library/LaunchAgents/` and fill in the values its first comment names. launchd does not
pass on your shell's settings: if you connected this computer with `OPENPASSWORD_HOST_HOME` set, or with `ZEO_ROOT` set so
that its identity is in `$ZEO_ROOT/state/openpassword-host`, add `OPENPASSWORD_HOST_HOME` to the plist's
`EnvironmentVariables`, naming that folder. Then:

```sh
mkdir -p ~/Library/Logs/ac.zeo/openpassword
mkdir -p -m 700 "$HOME/Library/Application Support/ac.zeo.openpassword"
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ac.zeo.openpassword.host-bridge.plist
OPENPASSWORD_BROKER=https://vault.example.com \
OPENPASSWORD_HOST_SOCKET="$HOME/Library/Application Support/ac.zeo.openpassword/host.sock" \
openpassword host status
```

Give the check the same broker and socket as the plist. Through the socket it fails if the bridge is not running; without
`OPENPASSWORD_HOST_SOCKET` it would sign with the identity file and succeed either way.

If you already run one as `org.openpassword.host-bridge`, carry its values over, including any `OPENPASSWORD_HOST_HOME`,
and stop it before starting the new one, so that only one bridge serves the socket:

```sh
launchctl bootout gui/$(id -u)/org.openpassword.host-bridge
rm ~/Library/LaunchAgents/org.openpassword.host-bridge.plist
```

If you keep the socket at its earlier path, nothing that uses `OPENPASSWORD_HOST_SOCKET` has to change.

## Running without a login session (macOS)

`deploy/macos/install-daemons.sh`, run once with sudo, installs the bridge and the keeper as system daemons under a named
account, from a copy of the client that only root can change. The program is in `/usr/local/libexec/ac.zeo/openpassword/`; the host's identity and state are in that account's
`~/Library/Application Support/ac.zeo/openpassword/state` and its logs in `~/Library/Logs/ac.zeo/openpassword/`. `ZEO_ROOT/state/openpassword-host`
is a link to the state folder, so `OPENPASSWORD_HOST_SOCKET` may name either. The account also gets the command
`~/.local/bin/openpassword`, which runs the installed client with the daemons' server, socket and identity, so
`openpassword host status` there needs no settings; a command of that name from elsewhere is left as it is. A ZEO_ROOT on a removable or external volume may also need
the system's permission for that volume.
