# Keys for agents

A program that must hold a key itself asks for it by name. The owner approves it once, or has allowed it in
advance, and the computer the program runs on receives it. Nothing is paired first.

For a key that OpenPassword can use on your behalf, prefer an [agent access](http-api.md): the program then never
holds the key.

## Once per computer and account

The computer is connected under **Workspace → Computers**, and its bridge is running:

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
command runs, so nothing the command changes is covered. A value in this layout is never sent whole and no agent access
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
