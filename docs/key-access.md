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
give the owner the public half as 43 base64url characters; the owner adds it once under **Workspace → Computers → Fleet
enrollment keys** with a passkey, choosing how many computers it may connect and for how long.

```sh
openpassword host fleet request > request.json          # on the new computer, as the account that will serve
openpassword host fleet sign --fleet ID --key fleet.pem --request request.json > statement.json   # where the key is kept
openpassword host fleet enroll statement.json           # on the new computer
```

A statement connects one computer key to one server, within ten minutes by default. The fleet key can do nothing else.
A computer it connected has no agent access and matches no standing rule. Revoke the key to stop new connections, or
revoke it and remove its computers.

## Running without a login session (macOS)

`deploy/macos/install-daemons.sh`, run once with sudo, installs the bridge and the keeper as system daemons under a named
account, from a copy of the client that only root can change. A ZEO_ROOT on a removable or external volume may also need
the system's permission for that volume.
