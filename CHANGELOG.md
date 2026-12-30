# Changelog

## Unreleased

- **Typed key requests, switched off for now.** A request may name the categories of item it wants and whether the key is received or signs; the broker checks them at approval and again at use. A broker takes them only with `OPENPASSWORD_TYPED_REQUESTS=1`: the command line sends a category with `--category`, the console cannot show it yet, and an older release would not enforce them after a rollback.

- **The owner can change an item’s category** through the item’s API (`category` on `POST /admin/items/:id`), and the approvals listing now names each item’s category. A release signing key keeps its category. There is no console control for this yet.

## 0.5.19 · 2026-12-30

- **A LaunchAgent for the host bridge on macOS.** `deploy/macos/ac.zeo.openpassword.host-bridge.plist` runs `openpassword host serve` in your login session; the guide says how to replace an `org.openpassword.host-bridge` one.
- **A program can use a connected HTTP API by changing its base address.** `openpassword host proxy --api API_ID` is a loopback door to one API: the broker holds the key, and its rules and approvals apply.

## 0.5.18 · 2026-12-29

- **`openpassword api`** lists the HTTP APIs an agent may call and calls one: `openpassword api API_ID POST /v1/servers --reason "..." < body.json`. It waits for the owner when a rule asks and prints the answer.
- **Agents can call connected HTTP APIs** through the broker (`/v1/apis`), when an owner allows their access to an API. The broker attaches the key; a call a rule asks about waits for approval. Choose the agents on the API's page; waiting calls show on Approvals.
- **One vault screen.** Private items are added, edited, shared, delegated and deleted in the vault, beside everything else, after unlocking in place. Setting up, recovering and upgrading the private vault is under Settings → Security. `/vault/private` now opens the vault.
- **Connect an application with one token.** Under Settings → Applications, the owner makes a token, pastes it into the application, compares the address and six-character code it claims, and approves (`op-app-handshake/v1`, docs/specs). No address or secret is typed.

- **Sign in with OpenPassword.** Applications can sign people in with OpenID Connect (authorization code with PKCE). Others are registered by hand under Settings → Applications → Custom OIDC.
- **State moves to `ac.zeo` places.** A personal installation now keeps its command settings in `~/.config/ac.zeo/openpassword` and the rest under `~/Library/Application Support/ac.zeo.openpassword` (Linux: `~/.local/share/ac.zeo/openpassword`). Existing state keeps being used where it is, with a one-line notice, until you run `openpassword migrate-paths` with the bridge, MCP servers and server stopped. It first keeps a checked copy under `backups/`, then moves each folder and leaves a link at its old place, so older releases still find it. Service installations are unchanged.
- **Your sign-in settings are under Settings → Security.** Passkeys, username, password and linked accounts moved there from the general settings page, which keeps the sign-in providers and model spending. `/login` is now the sign-in page's address. Each setting is one row, changed in its own small dialog; renaming yourself no longer asks for your password, and the console no longer offers to remove a password.

## 0.5.17 · 2026-12-28

- **An approval is used when the agent asks again.** A call asked again after the agent's process restarted made a second request and left the approved one unused. The same call by the same agent now takes over the one not yet sent, and is still sent once.
- **Parameters read as rows.** A waiting tool call shows each parameter by name, with the exact payload under **Raw payload**.
- **A tool call that waits for you now says why.** An agent must give a plain-sentence reason for a call you approve; without one it is refused before it reaches you. The card shows the reason first, then the tool and its parameters. A command line older than this release cannot send a reason, so its ask-first calls are refused until it is upgraded.
- **HTTP APIs in the vault.** An owner can connect an API under **New item → HTTP API**: its address, its key and the calls to allow or ask about. The key is never shown again. Agents cannot call it yet.
- **A map from address to code.** `ROUTES.md` lists every page, redirect and broker endpoint with the files that answer it, and a test fails when it falls behind.
- **A forgotten password can be reset, without email.** **Forgot your password?** on the sign-in page (`/login/reset`) shows a challenge. On the computer that runs OpenPassword, `openpassword auth reset <challenge>` names the account and prints a one-time code for that browser. Setting the new password ends the account's sessions; the private-vault passphrase is not touched. With `--remove-passkeys` the account's passkeys go too, for one that is lost or was made for another address.
- **Change your username.** Under **Settings → Security**, with your current password, without setting a new password.
- **Earlier upgrades are listed.** **Settings → Updates** keeps the last twenty finished upgrades from the console, with their outcome and time, starting with the first upgrade made by this release or later. After the next activation the page also gives the command that returns to the previous version, to run on the host; the console itself cannot ask for an older release.
- **A host bridge whose socket is deleted listens again.** `openpassword host serve` kept running after its socket file was removed, and every client was refused with no word from the bridge. It now notices within seconds and listens at the same path.
- **A computer can follow the server to a new address.** With `OPENPASSWORD_BROKER` set to the new address, `openpassword host move OLD_ADDRESS` re-files the computer's identity and the agent access kept there, once the old address confirms that the server moved there and the server at the new one knows the computer. No grant has to be given again.
- **A connected service can be signed in to from another browser.** Adding one now offers **Open sign-in page**, which works as before, and the sign-in link to copy to a browser profile or computer where you are signed in to the service. A sign-in that ends in a browser where this vault is not unlocked shows a 6-character code (good for 2 minutes, once) instead of an error; paste it, or the whole address, into the window you started from.
- **Updates has its own page.** **Settings → Updates** (`/settings/updates`) holds the running and latest versions and the Upgrade button; **About** keeps the version, source and API links. A browser that had followed the old redirect may keep opening About at that address until its cached redirects are cleared; the **Updates** tab works either way.
- **A read-only feed of what waits for you.** `GET /api/activity` lists pending requests by agent and service name, for a notification client, and `GET /api/activity/stream` sends each change as it happens. **Settings → Security → Notification feed** makes and revokes its token.

## 0.5.16 · 2026-12-27

- **Budgets in the console and the command line.** **Allow agent** now offers Read-only, **Ask each time** (what was called Full access), **Budget** ($1, $5, $20 or your own amount) and **Full access, uncapped**. A service shows what each agent has spent of its budget, with **Top up** and **Revoke budget**. A call that does not fit, or `openpassword request <reference> --budget 5.00usd`, puts a request on Activity and Approvals. Calls with no answer or no known price are listed on the service's page to be accounted for, and its price per credit can be changed there.
- **Spend budgets for connected services (engine).** An agent's access to a service can carry a budget in dollars: priced calls then run without asking until it is used up, each cost reserved before the call is sent and kept in a ledger that is only added to. A call with no price still asks, and the budget does not limit it. Every broker now holds an exclusive lock on its vault, so a second one does not start.

## 0.5.15 · 2026-12-26

- **Activity is the front page.** Opening the console lands on **Activity**, with everything that waits for you at the top and decided there, as on Approvals. **Overview** is still in the sidebar, at `/overview`.
- **The theme picker works after an upgrade.** A browser could keep the script of the release before, and Light, Dark and System then changed nothing. The script's address now carries the version.
- **Hand access on in one click.** After you allow an agent, **Copy** takes one line per agent: who, on which computer, the service, the access, and the item reference. **Copy access summary** in each row's menu does the same. The line holds no secret.
- **Upgrades read a signed manifest, not the release notes.** Each release now carries `MANIFEST.json`, signed with the release key, and Settings offers an upgrade only from it. A missing or edited line in the notes can no longer hide the Upgrade button. If this server has no release key and no unsigned opt-in, Settings now says so instead of offering an upgrade that would be refused.
- **Tool calls wait on Approvals.** A connected service's call that needs your yes was shown only on that service's page. It is now in **Approvals**, on the badge and on Overview, and also still on the service's page. After you decide, the page says what was decided and that an approved call runs when the agent asks again.
- **The CLI keeps a refreshed sign-in.** A refresh that succeeded could be undone when the revoke after it failed, which brought back the retired token. The new pair is now kept.

## 0.5.14 · 2026-12-26

- **One place to allow an agent.** A connected service shows who can use it in one table, and **Allow agent** opens one sheet: pick agents, choose Read-only or Full access. Grants made earlier with per-tool settings are shown as Custom and stay as they are until you pick a level. The tool switchboard is gone.
- **Quiet rows.** Revoke is one small control on each row instead of a button on each.
- **One ZEO look.** The console takes its colours, type and borders from the shared ZEO token sheet, in light and dark. The list of vault items keeps its width when a connected service is open.
- **`/health` names the release,** on the console and the broker. Beside `status` it now carries `version` (the release tag), `commit` and `released_at` (the time of the tagged commit). A source checkout answers `null` for the last two.
- **Ask for a connected service the way you ask for a key.** A service now has **Copy reference**. An agent that has access runs `openpassword request <reference>`; the request waits in Approvals and on the service's page, where you allow Read-only or Full access, or refuse.
- **A restart reads as a restart.** While an upgrade restarts the service, Settings shows **Restarting — reconnecting…** and keeps looking, instead of a `JSON.parse` error. Reads are tried again, and an answer the console cannot read is named in plain words.

## 0.5.13 · 2026-12-24

- **Upgrade from Settings works.** An upgrade started there failed and rolled back with `Unexpected entry in the state directory: updates`: the vault copy taken before the new release starts refused the folder the download is staged in. The copy now leaves that folder out. The fix ships in the new release's own upgrader, so an install on 0.5.11 can take 0.5.13 from Settings with no manual step.

## 0.5.12 · 2026-12-24

- **Search everything.** `Cmd/Ctrl+K` searches pages, vault items, connected services and agents, all in the browser. `/` goes to a list's own search box where there is one.
- **A tool switchboard.** On a screen 1280px or wider, agent access to a connected service opens as a third pane beside it.
- **Settings → About.** The version and updates moved here from the sidebar, which now shows who is signed in.
- **Fonts come from your install.** Instrument Sans and Spline Sans Mono are included with their OFL licences; no font is fetched from elsewhere.
- **A redesigned console.** One visual system across the screens, on desktop and phone, light and dark. Forms mark only what is optional, and long ones are grouped into sections. On a phone, the drawer for a connected service folds its policy and other agents into one line.
- **Breadcrumbs and keyboard shortcuts.** Breadcrumbs follow the address. `?` lists the shortcuts, and `Esc` or a dialog's close button asks before dropping what you typed. Signing in with a provider returns you to the page you started from.
- **Page addresses follow the navigation.** `/agents`, `/activity/usage`, `/settings`, `/settings/team`, `/settings/about` and `/vault/private`. The addresses used before redirect to these. Usage is now under Activity.
- **Settings in smaller pages.** The pause switches are under **Security** and identity applications under **Applications**; members under **People** and connected computers under **Computers**. **Approve request** is now the primary button, and a waiting write leads with the agent, the destination and the effect.
- **An Overview screen.** `/` shows what waits for you, the last few events and where things stand; it replaces landing on Activity.
- **Agents asking for access are answered on Approvals**, with everything else that waits. Activity starts with the events and links there; `openpassword pair` now prints the `/approvals` address.
- **One way into Private, and one place for access.** The Shared and Private pills are gone in favour of the tab; an item says **Who can use it** in one section, and its reference is copied without being printed. **Consumption** is now **Usage** and **Team overview** is **Team**.
- **New item no longer offers Save before a type is chosen**, its choices line up, and the updates panel sets the running and latest versions side by side with their names.
- **Activity reads by day.** Each event is one line in plain words, repeated model-request rows are folded together, and the filters sit behind **Filter**.
- **Vault search still finds an account by its service or linked item**, and the item count is the same on every page. A connected service's drawer no longer moves to another agent when one disconnects, and after a partial save it asks you to accept a changed tool again and skips the agents already saved.
- **One drawer for giving access.** Giving an agent access to a provider account opens beside the page, with **Read-only**, **Select all** and **Clear**, and its button stays in view. A connected service's drawer can show only the **Selected** tools, and each tool's switch is easier to hit.
- **Connections and Integrations are part of the vault.** `/connections` and `/integrations` redirect to `/vault`, sign-in with Google or Notion returns to the account, and what agents can do with a service is shown where you add an account for it.
- **Provider accounts are listed in the vault.** Add one from **+ New item**. Each opens like an item, with who can use it, **Add agent**, and its label, access, rotate and revoke actions.
- **Connected services live in the vault.** A remote MCP server is now added with **+ New item**, listed beside your other items, and opened like one: who can use it, and one drawer for adding an agent, with **Read-only**, **Select all** and **Clear**, one line per tool, and a Save button that stays in view. It says what was saved, asks before dropping unsaved changes, and no longer saves an empty choice that looked like a selection. The **Remote MCP servers** panel on Connections is gone. No data or route changes.
- **A public health check at `/health`.** The console answers `GET /health` without sign-in with `{"ok": true, "version": "…"}`, or 503 with `ok: false` when its broker does not answer or is not serving. Before this the address answered 404 on a console's public origin; `/api/health` keeps its fuller record.

## 0.5.11 · 2026-12-24

- **Use a remote MCP server through OpenPassword.** Connections gains **Remote MCP servers**: the owner signs in once to a Streamable HTTP server that uses OAuth, and OpenPassword keeps the tokens sealed and renews them. The owner allows agent access on a connected computer chosen tools, each with a daily cap and, by default for tools that do not only read, approval of every call with its exact arguments. `openpassword mcp` offers the allowed tools as `server__tool`; the agent never holds the server's token. A tool that changes stops working until it is allowed again, and a call with an unknown outcome is not sent again. New routes `GET /v1/mcp/tools` and `POST /v1/mcp/calls`. Adds four tables, `mcp_servers`, `mcp_states`, `mcp_grants` and `mcp_calls`, and alters none.

## 0.5.10 · 2026-12-23

- **Agents can ask for a login.** `openpassword secret exec --login PREFIX=NAME` (and `secret file`) delivers `PREFIX_USERNAME` and `PREFIX_PASSWORD` from one item, after the owner approves on a page that says the username is sent. Standing rules made for a key alone never send a username. Adds two tables, `secret_logins` and `secret_rule_logins`, and alters none.
- **The macOS daemon installer gives the account an `openpassword` command.** `~/.local/bin/openpassword` runs the installed client with the daemons' server, socket and identity folder. An existing command of that name that the installer did not write is left alone.
- **macOS daemons use the `ac.zeo` install layout.** `deploy/macos/install-daemons.sh` now installs the program under `/usr/local/libexec/ac.zeo/openpassword/` (`versions/` and a `current` link), and keeps the host's identity and logs under the account's `~/Library/Application Support/ac.zeo/openpassword/state` and `~/Library/Logs/ac.zeo/openpassword/`. Running it again moves an existing install; `DIR/state/openpassword-host` becomes a link, so socket paths in use keep working. If the cutover fails, or a host that was answering does not answer again, the installer tries to put back the previous jobs, definitions, program and state; if it cannot finish, it reports `STOPPED HALFWAY`, keeps what recovery needs, and has to be put right by hand.
- **`openpassword host status` no longer reports a connected computer as unapproved.** Without `OPENPASSWORD_HOST_SOCKET` it signs with the computer's own identity file, and it says `Connected as NAME to SERVER`. A connection request that has expired no longer makes the host's state look as if it were in two places. The message for an unpaired agent profile says that this is separate from connecting the computer.
- **Card and Bank account items, and one-click access.** New item gains Card and Bank account templates, each type with its own icon. On an item, an agent you have approved before can be allowed with one click (with a passkey): up to 8 hours at a time without asking again, until you remove the rule.
- **The macOS host daemon is `ac.zeo.openpassword.host`.** `deploy/macos/install-daemons.sh` names its two daemons by the org-wide `ac.zeo.<product>.<service>` pattern: the host bridge is now `ac.zeo.openpassword.host` (it was `ac.zeo.openpassword.bridge`) and the key-file keeper stays `ac.zeo.openpassword.keeper`. Running the installer again stops and removes the old `bridge` daemon. If a host was answering on the old socket, the old definition is removed only once the new host answers; if it does not after about 30 retries (each probe has its own timeout, so this can take longer than 30 seconds), the installer tries to remove the new job and load the old one again, as under the install layout above. If none was answering, the old definition is removed once the new jobs are loaded, without waiting for an answer. Its log file, `~/Library/Logs/ac.zeo/openpassword/ac.zeo.openpassword.host.log` for the account, is named for the new label.
- **The Anthropic Messages API, as a front door onto the chat route.** `POST /v1/messages` takes a Messages request (text, `tool_use` and `tool_result` blocks, `system`, `tools`, `tool_choice`, `stream`), runs it through the same model lease as `/v1/chat/completions` and answers in the Messages shape, streams included, so Anthropic-shaped clients such as Claude agents can use a model grant with no provider key. Fields that cannot be carried over exactly (`top_k`, `top_p`, `stop_sequences`, `thinking`, image and document blocks, `is_error`) are refused with 422 and the code `messages_unsupported`; `cache_control` and `metadata` are accepted and ignored. Text only; no new table. `openpassword host proxy` serves the route and takes its key as `x-api-key` too. Contract case `messages.refusals`.
- **`openpassword host proxy` can listen where a container can reach it.** `--bind ADDRESS` (a loopback or private address, never every address) and repeated `--host-name NAME` let a container call the proxy as, for example, `host.docker.internal`. The default is unchanged: 127.0.0.1 only. The proxy's key is still required on every request.
- **Fix a typo in a vault item without making a new one.** The item page has **Edit item** and a **Version history** list with **Restore**. `POST /admin/items/{id}` takes `expected_version` and any of `title`, `username`, `value`, and answers 409 when the item changed since it was read. `GET /admin/items/{id}/versions` lists versions without values and `POST /admin/items/{id}/restore` `{version, expected_version}` makes an earlier one current as a new version. The audit trail records which fields changed, never their values. Adds one table, `item_versions`, and alters none. Contract case `items.edit-and-restore`.
- **A removed computer is told so.** Its next request is refused with code `host_removed` (only after its own signature checks out), and `openpassword host reconnect` asks the owner to approve it again, signed with its old key so the workspace that removed it lists the request under Access → Approvals; the old identity is set aside once the new one is approved. Adds one table, `host_request_bindings`. The Computers list shows each state as a pill and offers the command for a removed one.
- **A refused passkey prompt reads as one short sentence,** not the browser's text, and the console offers **Try again** and **Sign in again**.
- **The sidebar is in five groups** (Home, Vault, Access, Activity, Settings), and ownership, visibility, role and delivery are option cards instead of dropdowns.

## 0.5.9 · 2026-12-15

- **A connection does not move while an approved write waits to run.** It now counts as unfinished work: let the agent run it, or revoke that access.
- **A release signer's approvals can be accounted for.** A spent one reads `used`, not `expired`; the computer and agent that asked can read a machine-readable receipt (`openpassword secret receipt`, or `secret sign --receipt FILE`); and a request to sign one file no longer replaces the waiting or approved request for another. See [receipts](docs/key-access.md#receipts-and-the-used-state).
- **Compatibility.** Adds one table (`release_uses`) and one index, and alters no table. A new request state, `used`, and a new route, `/v1/secrets/requests/:id/receipt`. A 0.5.8 client treats `used` as ended, as it did `expired`, and `secret receipt` needs a broker of this version. Uses spent before the upgrade have no receipt and still read `expired`.
- **The Dostoevsky gateway is now the Rust one.** It takes the same flags and answers the same client, and its journal is private to each run, so there is nothing to migrate. Building from source now needs Rust 1.97.0 as well as Go.
- **cross-spawn 7.1.2**, for a published command-injection advisory that affects Windows. It comes with the MCP SDK; only its client transport uses it, which OpenPassword runs in tests alone.
- **Agent requests wait at the top of Activity.** A request from an enrolled computer appears under **Waiting for you** on the Activity page as it arrives, the Activity tab counts waiting requests, and **Give … access** opens the form with that request already chosen. `openpassword pair` now says to give access at the Activity page.
- **The waiting-request count is live on every page.** While a page other than Activity is open, the count on the Activity tab follows new agent requests within seconds, without a reload.
- **Approve provider writes from Activity.** Writes waiting for approval appear under **Waiting for you** with their preview and **Approve request** / **Deny**, as on Approvals; deposited keys are listed there with their fingerprint and a **Review** link.
- **The owner is told when something new waits.** The tab's title shows how many agent requests, approvals and deposited keys wait, and with **Notify me when something new waits** turned on, the browser shows a notification when one arrives while the page is in the background.
- **Nebius Token Factory as a model provider.** A `nebius` connection (origin `https://api.tokenfactory.nebius.com/v1`) can back a model grant for `nebius.chat`, and its key can be deposited with `openpassword key deposit nebius ...`. A missing length limit is added as `max_tokens`.
- **Workspaces in the owner's order.** The owner can rename a workspace (`POST /admin/workspaces/{id}` `{label}`) and set the order of all of them at once (`POST /admin/workspaces/order` `{ids}`); the workspace list and the switcher follow it, and workspaces without a place come after, by name. The order is kept in a table of its own (`workspace_positions`), so the database stays compatible with earlier releases: one rolled back to keeps working and lists workspaces by name, and the order returns with this release.
- **Send WhatsApp template messages.** `twilio.messages.send_template` sends a template the owner listed on the connection, from its configured sender, after the owner approves it. A grant's new `send_limit` caps WhatsApp sends per day. See [the connector contracts](contracts/v1/README.md#whatsapp-template-sends).
- **A command-line or MCP caller can state the connector revision.** `openpassword invoke-json`, the MCP `invoke` tool and both Node clients now pass `connector_revision` to the broker, which refuses a revision it does not run.

## 0.5.8 · 2026-12-12

### Before you upgrade from 0.5.7

- **Take an encrypted backup and prove that it restores first** (the two steps are in the 0.5.0 notes below).
- **The updater still stops both services to switch releases,** as for 0.5.7.
- **0.5.8 adds tables to the database and alters none.** A computer key stored in a non-canonical base64url spelling is rewritten to the canonical one; it is the same key.
- **Before going back to 0.5.7,** delete any release signing item: 0.5.7 ignores its rules. A computer connected by a fleet key stays connected under 0.5.7; remove it under Workspace → Computers if it should not.

### Changes

- **Choose the release build directory.** `make package` still builds in `/tmp/openpassword-release-build`. On a host that keeps its scratch space elsewhere, set `OPENPASSWORD_BUILD_DIR` to an absolute path; every build you compare must use the same one. It may not lie inside `dist-release/`, and one checkout runs one release build at a time. A relative path, one with `..`, `.`, `//` or a trailing slash, or one whose parent is missing is refused before anything is changed.
- **A vault item can be held as a release signing key.** The owner names the one computer and agent key that may ask for it (passkey required); every use is then approved, can be fetched once within ten minutes, goes to one command's environment and never to a file written by OpenPassword or its client, and names who approved. A file deletion is now recorded only for a key that was delivered to a file. No standing rule or agent access can use it. Adds tables and alters none; an older release ignores the rules, so delete such an item before going back. See [release signing keys](docs/key-access.md#release-signing-keys).
- **A release can be signed without the signing key leaving OpenPassword.** A release signer item holds the Ed25519 client key and the Apple signing material; `openpassword secret sign` gets one approval, has OpenPassword sign the file whose SHA-256 that approval names, and gives the Apple material to one command. See [a release signer](docs/key-access.md#a-release-signer).
- **Computers can be connected without a click for each.** The owner registers a fleet enrollment key once (passkey), with an end date and a number of computers; its holder signs each computer's request and `openpassword host fleet` hands it in. The key does nothing else, can be revoked with or without the computers it connected, and each connection is an event. A computer so connected gets no API key without an approval.
- **macOS daemons for the bridge and the keeper** (`deploy/macos/install-daemons.sh`): they run with no login session and come back after a restart.
- **`openpassword host serve` starts again after a crash or power loss**: it removes a socket that nothing is listening on.

## 0.5.7 · 2026-12-12

### Before you upgrade from 0.5.6

- **Take an encrypted backup and prove that it restores first** (the two steps are in the 0.5.0 notes below).
- **The updater still stops both services to switch releases,** as for 0.5.6.
- **0.5.7 adds tables to the database and alters none.**
- **A client that matches `provider_unavailable` needs a look:** most such failures now answer with a more exact message (below).

### Changes

- **An agent can use a stored key without receiving it.** The owner sets a call policy on a `stored_secret` connection (service origin, key header, methods and paths; passkey required) and allows `stored_secret.call`; the agent calls the service through OpenPassword, which adds the key. A `GET` runs at once and any other method waits for approval of that exact request. Calls go only to public addresses unless the operator lists the host in `OPENPASSWORD_SECRET_CALL_PRIVATE_HOSTS`, and the service receives the key, so set a policy only for a service you trust with it. See [using a stored key](docs/key-deposits.md#using-a-stored-key).
- **An agent can ask for a key by name and receive it.** `openpassword secret exec --secret VARIABLE=NAME` puts it in one command's environment; `openpassword secret file` writes a mode 0600 `.env` file under `ZEO_ROOT` that is deleted at its end time or on revoke. Nothing is paired first: the request waits under Approvals, the owner picks the vault item and approves with a passkey, and may always allow that agent, computer and name. Requests, deliveries, deletions and revokes are events; the key is in none. Programs running under one operating system account can read each other's key files and environment: give a program its own account to keep its keys from the others (`secret exec`, which writes no file, is the stricter form). A key already read must be changed at its service. To start using it: upgrade the server, install the 0.5.7 client on each computer that will receive keys, connect it under Workspace → Computers and keep `openpassword host serve` running there; then approve the first request from each new agent key, optionally allowing it from then on. See [keys for agents](docs/key-access.md).
- **Approve a number of calls once.** When giving an agent access, the owner may allow up to 1000 image generations, image edits or key reveals without a tap for each, until the access ends. Publishing and sending still ask every time.
- **A failed provider call says what failed.** `provider_unavailable` is now `provider_rejected` or `provider_error` with the HTTP status and, where OpenPassword knows them, the provider's error code and type, `provider_timeout`, or `provider_unreachable`. The provider's free text is not passed on.
- **Image calls get three minutes,** not one, through the broker, the console's proxy and the client.
- **Approvals refresh by themselves** every three seconds while the page is on screen.
- **A stored key can be revealed to one enrolled computer, and `openpassword secret exec` starts a program with it.** For a program that must hold a key itself, the owner allows `stored_secret.reveal` on that connection (off by default, passkey required); the grant must be bound to an enrolled computer, the owner approves each reveal unless the grant has a daily allowance, and the key is in the one answer only (`no-store`), never in a record. `openpassword secret exec --env NAME=PROFILE -- COMMAND` puts it in COMMAND's environment and nowhere else. A revealed key cannot be taken back: rotate it at the service after revoking.
- **SSH targets by purpose.** An agent asks for a target by the name the owner gave it, such as `deploy-profrod-site`, with `openpassword ssh run deploy-profrod-site HOST`; `openpassword ssh targets` lists the ones its agent access may use. A target name can no longer be a UUID. A name or id it cannot use, and a malformed one, are refused with a pointer to that list. See [the contract](contracts/v1/README.md#leased-ssh-access).
- **Lease removal finishes on its own.** A lease whose processes would not end is removed again by the keeper once they have, instead of waiting for the owner. On Linux a lease's timer now counts through suspend and wakes the host to end it; on macOS a timer file left by an earlier boot is no longer listed as armed. An owner who wants to inspect an unclean lease must do so before its processes end: the keeper then deletes its leftover files and account.
- **The running build says which build it is.** `/health`, which answers without sign-in, carries a `build` object: `packaged` with the version, commit, tree and source epoch of the release record, `checkout` when there is no record, or `invalid` when the record is unreadable, malformed or names another version than the package. The existing `OpenPassword-Release` header stays the one release identity on every reply. The connector operation names are shown only to the workspace owner, on `/admin/build`. An upgrade to a release that carries this fails when the broker it switched to does not report itself as the packaged build of the version just installed; recovering or rolling back to a release that does not carry it is not asked for it.

## 0.5.6 · 2026-12-09

0.5.5 was prepared on 7 December but never tagged or published; everything in it is here, with what was merged after it.

### Before you upgrade from 0.5.4

- **Take an encrypted backup and prove that it restores first** (the two steps are in the 0.5.0 notes below).
- **The updater still stops both services to switch releases,** as for 0.5.4.
- **Adding a deposited key needs a passkey.** An owner who has not added a passkey to their profile cannot approve a key deposit until they do; nothing else changes for them.
- **Gemini and Threads/Bluesky text refuse hidden characters.** A Gemini image prompt with direction-changing or zero-width characters is now refused, as approved Threads and Bluesky text already was.
- **Send plain commentary to `linkedin.post`.** Remove any LinkedIn `little` escaping your client applies. OpenPassword now escapes the commentary for literal display, including any backslashes your client supplies. Resubmit any pending or approved LinkedIn post from before the upgrade with a fresh request key and approve it again. A refused commentary is answered 422 with the rule it breaks: no visible text, a control or format character (named by code point), or more than 3000 UTF-16 units after escaping.
- **If the host sets `ZEO_ROOT` and the broker has no `OPENPASSWORD_HOME`, look at where its data is.** The broker's default data directory becomes `$ZEO_ROOT/state/openpassword`, and the CLI's `$ZEO_ROOT/state/openpassword-cli`, unless the earlier place (for the CLI `~/.config/openpassword`) already holds state: then that place keeps being used and nothing is moved. State in both places is refused at start, with both named. The supplied systemd units set `OPENPASSWORD_HOME`, so they are not affected; anything you back up by path should be checked against where the broker really keeps its data. (#113, #125)

### Changes

- **Install the command from the Computers block.** Workspace → Computers shows a block that first installs `openpassword`, pinned to the digest of this release's CLI (read from `/openpassword-cli.sha256`), and then connects the computer. The installer still refuses any bundle other than the pin. The panel shows the digest and the version with a link to the release page, so the owner can compare it once with the release notes; if the digest cannot be read, the panel says so and shows no block. Each release's GitHub notes carry a `CLI digest (sha256)` line. (#111)
- **Connect a computer without a code.** At the `openpassword host connect` prompt a pasted connection code works as before; pressing Enter now asks instead. The computer sends its label and a new key, prints a link, a short code and the key's fingerprint, and waits for up to 10 minutes. The owner opens the link, checks the code and approves with a passkey (an owner without a passkey cannot approve until they add one) or refuses. Running the command again resumes the same request. (#114)
- **Gate targets: longer leases, disk quotas, a standing daily allowance.** A target marked `gate` can be leased for up to 3 hours (any other target stays at 1 hour) and gets a per-lease disk quota (12 GiB and 1,500,000 files by default, 1 GiB and 100,000 for any other target; the owner can set both). The quota is fixed when the request is made, so the owner approves it. The owner can also give one agent's access to a gate target a standing daily allowance (1 to 50 requests a day, set with a passkey): requests within it are approved as they are made and logged as standing approvals, and past the day's number each request needs a tap again. Targets made before this release keep a 1-hour limit. The keeper's signed list moves to version 3. (#116)
- **The running release is named in a response header.** Broker responses carry `OpenPassword-Release`: the package version, then `+` and the first 12 characters of the commit for an installed release, taken from its `RELEASE.json`. If that file disagrees with the package, no header is sent. The header is sent without sign-in. (#77)
- **A read-only installation check.** `deploy/verify-install.sh` checks that both units are active, that every listener is on loopback on its configured port, that both health endpoints answer and that the state directory is closed to group and others; with `--outside` it also checks from another machine that only HTTPS answers. It changes nothing. (#74)
- **Reverse proxy templates.** `deploy/edge/` has a Caddy site that forwards to the console on loopback, a drop-in that makes Caddy wait for a late network interface, an example private-network policy and a README. The corresponding-source download now carries every tracked file that ships, and `scripts/package.sh` stops if one is missing. (#72)
- **State under `ZEO_ROOT`.** On a host that sets `ZEO_ROOT`, the broker's data directory, the CLI's tokens, the host identity and the operator token are kept under `$ZEO_ROOT/state/<tool>`. A tool whose state is only in its earlier place keeps using it and nothing is moved; state in both places is refused with both named. Without `ZEO_ROOT` nothing changes. (#113)
- **An enrolled computer is not CLI state.** The CLI no longer counts a computer's host identity (the `hosts/` folder) as its own state when it chooses where to keep its files, so a computer enrolled as a host no longer stays in the home folder or refuses to start. (#125)
- **Passkey, not fingerprint.** The console says passkey wherever it said fingerprint for signing in and approving, including the offer to add one after a sign-in. Key and recipient fingerprints keep their name. Nothing changes in behaviour.
- **SSH targets by purpose.** An agent asks for a target by the name the owner gave it, such as `deploy-profrod-site`, with `openpassword ssh run deploy-profrod-site HOST`; `openpassword ssh targets` lists the ones its agent access may use. A target name can no longer be a UUID. See [the contract](contracts/v1/README.md#leased-ssh-access).
- **An optional outbound address filter for the broker.** `deploy/egress/openpassword-broker-egress.conf` is a systemd drop-in that stops the broker unit exchanging traffic with link-local addresses, where cloud metadata services usually answer; a block for private ranges is included, commented out. Nothing installs or enables it, and it has not yet been proved on a systemd host. Check your DNS resolver first. See [the drop-in's README](deploy/egress/README.md).
- **A test double for client code.** `@openpassword/client/double` answers pairing, tokens, connections and operations on loopback with the broker's statuses, returns the results your test gives it, and records what was asked. It holds no credential and calls nothing outside the process.
- **`make doctor`.** It says which required and optional tools this machine has, and installs nothing.
- **Move a connection to another workspace.** The owner moves one connection with the agent access that uses it, its incoming webhooks and the computers that access is bound to, with a passkey; a dry run lists what would move and what stops it first. See `docs/connection-move.md`.
- LinkedIn approvals show the complete post commentary, requested author, visibility, distribution and publication state. The exact request remains available in the approval details.
- **A request body with a number too large to hold is refused.** A JSON number beyond what a double can represent (`1e400`) anywhere in a request now gets 400 instead of being read as `null`. Valid requests are unchanged. See [the contract](contracts/v1/README.md#request-digest).
- **Read selected Telegram and WhatsApp messages.** Telegram reads return bounded updates from approved chats. WhatsApp reads list or fetch messages by direction for the configured sender. See [the connector contracts](contracts/v1/README.md#connector-reads).
- **Rename a connection.** People who manage a connection can rename it without changing its sharing, credentials, grants, or pending approvals.
- **The request digest is defined.** How `receipt.request_digest` is computed is written down byte for byte, with language-neutral cases. Nothing changes in behaviour. See [the contract](contracts/v1/README.md#request-digest).
- **What the GitHub door admits is written down.** The checks the door routes make before answering that no door is enrolled now have language-neutral cases in the contract, run against the server. Nothing changes in behaviour. See [the contract](contracts/v1/README.md#github-door-admission).
- **A request still running is reported as running.** `GET /v1/approvals` no longer labels an in-flight request `executed` and tells it to fetch a result that is not recorded yet.
- **An agent can ask where its approvals stand.** `GET /v1/approvals` lists the requests of the calling grant as waiting, approved, declined, running or executed, with one plain line each. See [the contract](contracts/v1/README.md#approval-status).
- **Key deposits.** A computer enrolled as a host can hand one service key to the owner with `openpassword key deposit PROVIDER ACCOUNT_NAME ACCOUNT_ID (ENV_FILE VARIABLE | --stdin) [--wait]`, without anyone pasting it. The key is sealed at once and never printed; the owner compares its fingerprint and adds it as an organization connection with a passkey approval, or refuses it. A deposit lasts a day. `openpassword key fingerprint` compares copies of a key across files without sending them. A new `stored_secret` provider keeps a key for a service OpenPassword does not call; no grant can use it. See [key deposits](docs/key-deposits.md).
- **Gemini image editing.** A Gemini connection can make one edited image from up to eight PNG reference images uploaded first with `POST /v1/gemini/references`, at 1K or 2K, each call needing its own approval that shows every reference's digest and size. See [the contract](contracts/v1/README.md#gemini-image-editing).

## 0.5.4 · 2026-12-06

### Before you upgrade from 0.5.3

- **Take an encrypted backup and prove that it restores first** (the two steps are in the 0.5.0 notes below).
- **The updater still stops both services to switch releases,** as for 0.5.3.
- **Stored artifacts now share one limit:** each workspace may keep at most 256 MiB of unexpired artifacts, whichever operation made them.

### Changes

- **A Gemini image route.** A Gemini connection can make images with one allow-listed model, each paid call needing its own approval. The key is sent only in a fixed request header, redirects are refused, and the image is kept as a stored artifact; every kind of stored artifact is now bounded to 256 MiB for each workspace. See [the contract](contracts/v1/README.md#gemini-image-generation).
- **YouTube playlists and video details.** The Google connection can read videos, list playlists, create private playlists, add a video to a playlist the owner listed on the connection while it reads as private, and edit a video's details. Making a video or playlist public is not offered. See [the contract](contracts/v1/README.md#youtube-playlists-and-video-details).
- Workspace owners can expand a registered identity application to see its status, ID, audience, callback URL, and expiry.

## 0.5.3 · 2026-12-05

### Before you upgrade from 0.5.2

- **Take an encrypted backup and prove that it restores first** (the two steps are in the 0.5.0 notes below).
- **The updater still stops both services to switch releases,** as for 0.5.2.
- **Sessions from before the upgrade count as old,** so adding your first passkey from one asks you to confirm with your connected account or to sign in again.
- **A script that starts `openpassword host proxy` must read the key file the proxy prints** and give that key to its SDK. Requests without it are refused.
- **Building a release now needs `flock`** (util-linux) on the build host.
- **If you go back to 0.5.2 and keep the live vault,** grants approved as a bundle stay active but **Stop all** is gone: stop the bundle before you go back, or revoke its grants one by one afterwards. A grant's setting that supplies a missing length limit stops working too, so a request without one is refused again. The documented return procedure instead restores the copy of the vault taken before the upgrade.

### Changes

- **Two release builds on one host can no longer both start.** `make package` now takes a `flock` lock instead of relying on only one caller managing to create the build directory, which not every `mkdir` guarantees.
- **A second proxy start no longer overwrites a running proxy's key.** The key file is written once the proxy listens, is named for the profile and the port, and is removed when the proxy is stopped.
- A broker or console given a listening socket away from the loopback address now closes it at once, so that a caller already waiting on it is not answered while the process ends.
- **The host proxy asks its callers for a key.** Each run writes a new one to a private file, to be given to the SDK as its API key.
- **Streaming clients that ask for usage, and turns with no content.** Chat completions accept `stream_options` (`include_usage`) on streamed requests and an assistant message with tool calls and no `content`. A request that asks for usage, and every embeddings request, now reaches the provider byte for byte; embeddings no longer have `encoding_format` added. See [the contract](contracts/v1/README.md#what-bytes-reach-the-provider).
- **A loopback signing proxy for stock SDKs.** `openpassword host proxy` serves one host-bound grant profile on 127.0.0.1 to an unmodified OpenAI SDK, adding the access token and a host proof and passing chat completions, embeddings and the model list through. See [the instructions](docs/operations.md#use-an-openai-sdk-with-a-host-bound-grant).
- **Larger agent requests, and embeddings from token ids.** A chat request takes up to 128 tools, 128 tool calls in one turn, 512 messages and 1 MiB. `/v1/embeddings` also takes token arrays and `encoding_format` `float` or `base64`, reserving token ids at their exact count and checking every vector's width. See [the contract](contracts/v1/README.md#embeddings).
- **Some chat requests reach the provider byte for byte.** On a grant with the length-limit setting, or when the request has `response_format`, a reply that is not streamed is requested in the caller's own bytes, with at most the added limit inserted; duplicate names, invalid UTF-8 and a byte order mark are refused there. Other requests are forwarded as before. See [the contract](contracts/v1/README.md#what-bytes-reach-the-provider).
- **Chat messages accept an optional `name`,** and a `tool` message's content may be a list of text parts. See [the contract](contracts/v1/README.md#chat-messages-names-and-tool-text-parts).
- **Chat completions accept `response_format`** (`text`, `json_object` or `json_schema`) on `openai` connections; its size counts toward the budget reservation. See [the contract](contracts/v1/README.md#chat-settings-response_format).
- **A model grant can supply a missing length limit.** With **If a request sets no length limit, use this grant's limit** on, a chat request that names no bound gets the grant's per-request limit instead of being refused, and that is what is reserved against the budget; its records say `limit added by OpenPassword: N`. It is on by default in bundle lines, an unchecked option when giving access by hand, and off for existing grants. Requests that name a bound are unchanged. See [the contract](contracts/v1/README.md#a-grant-that-supplies-a-missing-length-limit).
- **Grant bundles: one approval for many exact grants.** An enrolled host sends a file of grant requests with `openpassword bundle submit`; the owner opens one page that shows every line in plain words and dollars, adds a missing service account there, and approves all of them or none. Agents collect with `openpassword bundle collect`. A bundle waits 24 hours, and **Stop all** revokes its grants. See [grant bundles](docs/grant-bundles.md).
- **Sign in with your fingerprint.** After a sign-in, an owner or member without a passkey is offered one click to set it up: no name, no password. The first passkey rests on a sign-in at most five minutes old (an older session confirms with its connected account), later ones are approved with a passkey already held. The sign-in page offers the fingerprint first, **How you sign in** replaces the passkey and password forms, and a password is optional everywhere. Sessions from before the upgrade count as old.
- **First-run setup asks nothing about the server.** The page no longer asks where OpenPassword runs or how it was installed; it shows the one command that prints a setup code for this installation, on the code screen only. With a Google owner configured it offers **Continue with Google**, names the expected account in masked form while no owner exists, and keeps the setup code behind **Other ways to set up**. Setup and sign-in fields say whether they are required.
- **Giving an agent access, and adding a service account, read in plain words.** Every action is described and says when it will ask you first, prices and limits are typed in dollars, each service names what it can be limited to, and every field says whether it is required. The **Access grants** page is now **Agent access**.
- **The Workspace page is arranged by task** (How you sign in, People, Computers, Sign-in options, Safety, model spending in dollars, Advanced), in plain words, with every field marked required or optional. Removing your only way to sign in is explained before you try.

## 0.5.2 · 2026-12-03

### Before you upgrade from 0.5.1

- **Take an encrypted backup and prove that it restores first** (the two steps are in the 0.5.0 notes below).
- **The updater still stops both services to switch releases,** as for 0.5.1.
- **An owner created through Google has no other way to sign in** until you add a password under My profile (a passkey needs one first). Removing the two Google settings, or going back to 0.5.1, locks such an owner out until the settings and this release are back.

### Changes

- **The console can set a money budget on an embeddings grant:** mark the model as input price only and leave the output rate empty.
- **A deployment can name the owner's Google account.** With `OPENPASSWORD_SIGNIN_GOOGLE_CLIENT_FILE` and `OPENPASSWORD_OWNER_GOOGLE_EMAIL` both set, the sign-in page offers **Continue with Google**, also on a new installation: where Google runs that mailbox (`@gmail.com`, or a Workspace account of the address's own domain), signing in creates the owner, or links an existing owner who has neither a Google account linked nor a passkey, without a password. For any other address, link Google from a signed-in owner session. Only the Google account first admitted for the address is accepted afterwards, and a linked account is changed only by unlinking it first. Claims, links and refusals appear in Activity. With neither setting, sign-in is unchanged; with only one, or an unsound client file, the broker refuses to start. See [the deployment reference](docs/operations.md#owner-sign-in-with-a-google-client-from-the-deployment).

## 0.5.1 · 2026-12-03

### Before you upgrade from 0.5.0

- **Take an encrypted backup and prove that it restores first** (see the 0.5.0 notes below for the two steps).
- **The updater still stops both services to switch releases.** It asks the broker to drain for up to 90 seconds, stops it, copies the vault, proves the new release and then starts it. The held socket, hand-over and side-by-side pieces listed below are not used by the shipped units or the updater yet.

### Changes

- **Chat completions accept `reasoning_effort` and `max_completion_tokens`** on `openai` connections. Exactly one of `max_tokens` and `max_completion_tokens` is required. See [the contract](contracts/v1/README.md).
- **A budgeted embeddings route, `POST /v1/embeddings`,** for `text-embedding-3-large`, under the same grant, model lease and budget as chat, with an input-only embeddings tariff. See [the contract](contracts/v1/README.md).
- **Returning to the release before an upgrade** has a procedure and a command (`deploy/return.ts`) for when the updater refuses `--rollback`; it loses what was written since (see [engine operations](docs/engine-operations.md)).
- A broker that is told to stop twice still finishes the requests it has: a second delivery of the same signal used to end it at once.
- The JavaScript client, and with it the CLI and MCP tools, sends a request again by itself, starting new attempts for up to 30 seconds, when the broker answers `broker_updating`: nothing was sent to a provider or billed. No other refusal is repeated; a call that may be billed is left to the caller, so that it is never charged twice without asking.
- The console has its own server entry (`server/console.ts`). It can take its listening socket from the service manager, stops accepting when told to stop, and gives open calls such as model streams up to 65 seconds. The shipped units still run `next start`.
- A broker with a held socket can hand the vault to the next one (`OPENPASSWORD_HANDOVER_DIR`): it stops writing, finishes the model replies in progress for up to 60 seconds, and leaves their cost for the serving broker to record once. A model call refused with `broker_updating` was not sent and can be sent again; one ended with `broker_update_interrupted` may be billed, its charge is held, and it must not be retried without asking. The shipped units do not use this yet.
- An updater can hold the broker before it opens the vault, and have it prove itself before it accepts callers (`OPENPASSWORD_HOLD_FILE`, `OPENPASSWORD_PROOF_FILE`). Nothing sets these yet.
- The broker can take its listening socket from the service manager (`LISTEN_FDS`), so that connections made while it restarts wait for it. The shipped units do not use this yet. Closing the broker now answers waiting activity reads at once.
- **An unusable operator token is refused before the vault database is touched** (`operator_token_unusable`).
- **The vault records its format.** A release refuses to open, and the updater refuses to activate, a release that cannot read the vault. This is the base for returning to the previous release after new writes; releases from before the record are still held back by the earlier checks.
- **A console change sent twice is applied once.** `/admin/` and `/profile/` writes accept an `Idempotency-Key`; the console sends one and reuses it while it waits out a restart. Saved answers older than five minutes are removed at the next cleanup (at start, about once a minute, or before a keyed change), even when nothing else is written. See [the contract cases](contracts/v1/README.md). Sign-in, sign-out, switching workspace and revealing a stored value are outside this.

## 0.5.0 · 2026-11-29

### Before you upgrade from 0.4.1

- **Take an encrypted backup and prove that it restores first** (on the server, `sudo /opt/openpassword/current/deploy/backup/backup.sh --encrypt > FILE.age`; then, on the operator's own computer, `bash operator-backup.sh check FILE.age`).
- **There is no direct way back once 0.5.0 is public:** starting 0.5.0 adds workflow state to the vault database, and the updater then refuses to activate a release without workflow support, `--rollback` to 0.4.1 included. If activation fails before 0.5.0 goes public, the updater restores 0.4.1 and the matching vault copy itself. After that, returning means restoring the pre-upgrade copy or backup by hand, which discards everything written since, revocations included (see [engine operations](docs/engine-operations.md)). An upgraded private vault, an enrolled passkey or a configured model custodian also blocks releases that cannot handle them.
- **Check every HubSpot connection that publishes issue bundles:** exactly one of its selected resources may begin with `/`, and it must be a valid absolute folder ending in `/` (up to five segments of letters, digits, `_`, `.` and `-`, each starting with a letter, digit or `_` and at most 80 characters long). That entry is now the upload folder.
- **Building from source now needs Go:** the two engine binaries are built from pinned Go modules, so a source build needs Go 1.25 or later and access to a Go module proxy, or a module cache that already holds the pinned modules. The release gate uses Node 24.19.0 and Go 1.26.2.

### Company onboarding

- First administrators choose local or remote setup, confirm installation control with a CLI code, and land in Team overview.
- Owners can save a shared login, issue a workspace member token, and follow a real teammate reveal to item history. The same screen supports offboarding.
- Added a repeatable two-browser company demonstration with synthetic credentials and a presenter guide.

### Durable activity and workflows

#### Stream delivery and recoverable operator backups

- Batches up to 64 ordered event references in one journal record. Broker writes wake the publisher and workflow scheduler. Lightweight shell supervisors release engine processes on broker exit, except that a stuck workflow engine can survive a forced broker kill outside systemd (see [engine operations](docs/engine-operations.md)).
- Adds operator-side backup jobs with durable progress, resumable encrypted delivery, checksums, and a restore check using the operator’s key. See [engine operations](docs/engine-operations.md).
- Adds a 60-agent streaming workload, per-process idle measurements, and backup interruption cases to native acceptance.

#### Initial engine integration

- The console and CLI now read activity carried by a private Dostoevsky gateway. Existing activity cursors survive restarts. Usage and metering transitions have a transactional delivery queue.
- Ephemeral drives enrollment expiry, approval decisions, revocation and credential-rotation propagation, the backup snapshot step, and offline rotation of the vault wrapping key.
- The local client can retry a lost device-token response. An expired pairing now reports the reason to the operator.
- Gate builds include both pinned engine binaries. See [engine operations](docs/engine-operations.md) for retention, rollback, recovery and verification.

### Human vault security and remote model custody

- Added passkey sign-in and single-use passkey approval for enrolled profiles. Approval is required by default for every console change under `/admin/` and `/profile/`; the exceptions are session handling, the approval ceremony itself, routine writes of client-encrypted private-vault data and the sealing ticket that precedes an approved connection change. Confirming an app sign-in asks for approval too. Removing a passkey discards that profile's pending approvals in all of its sessions. Changing an existing sign-in password also requires the current password.
- Owners can share a readable item revision with a named recipient or a group using independently verified recipient cards. Group publication is atomic and roster changes withdraw prior group shares. Editing, deletion, expiry or owner revocation ends further delivery.
- Added offline recovery kits, optional named recovery custodians, and browser unlock with a compatible user-verifying, device-bound PRF authenticator. Device enrollment expires after thirty days and can be revoked online.
- Model connections can use a separately administered OpenPassword gateway. A scoped downstream access token replaces the provider key on the routing host. Both services enforce their own model lease. Generic operation invocation now rejects leased chat calls that must go through metering.
- Added an opt-in external wrapping-key requirement and installer downgrade checks for active passkey or model custody records. See the security operations guide for limitations and review status.

- Owners can upgrade existing single-key private vaults in the browser. The upgrade re-encrypts every item, preserves gateway connections and switches the vault atomically. Stale clients must unlock again and pending CLI deposit receipts expire.

- New personal vaults use a separate vault passphrase and client-generated 256-bit key. New and edited items have random per-item encryption keys. Existing vaults and items remain readable.
- Added owner-authorized, single-use CLI deposits. The owner seals the item in the browser; the CLI submits only a five-minute receipt.
- The release gate validates dependency publication age and the signed standalone client. Workstation updates require independently provisioned trust. Root recovery checks its installed runtime and suppresses child stderr.
- Added cross-site mutation rejection and reauthorization of buffered model responses and streaming chunks. See SECURITY.md for trust boundaries, remaining gaps and staging tests.

### Fixes since the review

- `openpassword version` reports the release that carries it; 0.3.x and 0.4.x, including 0.4.1, printed `0.2.0`.
- The updater starts again the host units that systemd stops together with the broker and console, such as a reverse proxy that requires the web service. A unit that was already stopped is left alone. If one fails to start, the command fails and `--recover` retries it without stopping healthy services.
- The CLI and MCP report why the broker refused a request, for example `Broker returned 400: Expired pairing`. Only text the broker marks as public is shown, so both the broker and the client need this version.
- App sign-in confirmation now reaches the application: the page's content security policy blocked the redirect to the callback in Chrome. Registration refuses a callback whose host is not a domain name or IPv4 address; applications registered earlier are not re-checked.
- Removing a passkey and discarding its pending approvals happen in one transaction.
- **Check before upgrading:** a HubSpot issue bundle's upload folder is no longer fixed in the code. Exactly one of the connection's selected resources may begin with `/`, and it must be a valid absolute folder ending in `/` (see [issue bundles](docs/operations.md#issue-bundles-and-dispatch-controls)). A connection with no such entry, a second entry beginning with `/`, or an invalid one cannot publish issue bundles.
- The README and operations guide say who runs each command, where, and whether it needs sudo.

### HTTP API

- Published the core agent API contract at `GET /v1/openapi.json`. Added a direct HTTP walkthrough, a dependency-free Node fetch example for host-bound grants, and a TCP integration test covering approval, invocation, replay, rotation and revocation.

### Native harness integrations

- Generate a local, per-agent executable with `harness prepare`. It pins the broker, OS identity, agent profile and host signing socket and supports a remote deployment.
- Added native coding-assistant skills, Python framework tools, Rasa custom actions and a TypeScript subprocess client. The [setup guide](examples/harnesses/README.md) covers all 16 adapter targets. MCP registration remains optional.
- Added stdin JSON operations with idempotency keys and connection identity checks, plus regression coverage for authorization, revocation and profile pinning.

## 0.4.1 · 2026-11-25

- Add `deploy/backup/operator-backup.sh`, one file the operator runs on his own computer: `init` creates his key pair and shows only the public line to hand over, `check FILE.age` proves a restore (table names and counts only, the opened copy deleted on exit).
- Add an encrypted backup that needs no secret on the host: `backup.sh --encrypt` writes the snapshot to stdout as age ciphertext for the operator's public key, so the host can encrypt but never decrypt, and `restore-encrypted.sh` opens it on the operator's machine with his private key and checks the vault. As root the snapshot and the encryption run inside one transient unit with a tmpfs runtime directory that systemd removes (cancelling stops and joins the unit); otherwise the plain snapshot is staged only on tmpfs or ramfs, and the backup refuses when swap could write it to an unencrypted disk. The recipient file is validated once (regular file, owner, no group or world write, only `age1` keys) and the validated keys are passed to age. `restore-encrypted.sh` examines the archive before extracting: only regular `vault.sqlite`, `master.key` and `operator.token`, each once. Tests: `make backup-age-test`, `make backup-age-systemd-test`. The host-held borg backup remains optional and is not enabled by the updater.
- **Deployment note:** set `OPENPASSWORD_TRUST_PROXY=127.0.0.1` in the broker drop-in when the reverse proxy runs on the same host; without it every client shares one 60-a-minute bucket for sign-in and pairing.
- Sign-in and pairing limits are per source address when `OPENPASSWORD_TRUST_PROXY` names the reverse proxy (off by default; forwarded addresses from other peers are ignored; wildcards and over-broad ranges are refused). Behind a proxy without it, all clients share one bucket.
- Add a per-grant ceiling on authenticated `/v1` requests, 600 a minute by default (`OPENPASSWORD_GRANT_RATE`; an empty or malformed value refuses to start, and only an explicit `0` disables it, with a warning). Expired counters are swept so many sources cannot grow memory without bound.
- Add `openpassword artifact ID [SHA256]`, which writes an artifact's exact bytes to stdout (for example a Gmail page read) through the CLI, so a caller that holds no token can fetch it. With a digest (the `content_sha256` from the invoke result, with or without the `sha256:` prefix) it verifies the bytes first and writes nothing on a mismatch.

## 0.4.0 · 2026-11-25

The wording of this entry on host switching and rollback was corrected after the archive was built; the corrected text ships in the 0.4.1 source. The 0.4.0 archive was never published as a separate release and carries the earlier wording.

### Scope since 0.2.0

The comparison starts at the published 0.2.0 source commit `6a7a4b6`, integrated into main by `21ffd6f`. It includes the maintainer and council branches in the candidate history. Items that already shipped from main in 0.3.0 and 0.3.1 (bundled Node, verified archives, backups, the `openpassword-` header rename, the loopback console bind) are listed under those versions and not repeated here. The 0.2.0 baseline already provided account linking, organization and personal credential ownership, independent sharing expiry, consumption recording, and remote CLI/MCP integration for coding agents.

### Personal vault, approved hosts and agent grants

- Personal vault items have browser-encrypted names and secret values. Each profile unlocks its own vault with a separately saved recovery key. Hiding the page, navigating away or five minutes of inactivity locks it. Explicit delegation creates a personal provider connection with a gateway-readable copy. Editing the private item leaves copy rotation to its owner.
- First administration, host enrollment and agent approval are separate. A CLI host registers an Ed25519 public key using a one-use web ticket. Its Unix socket service signs CLI and MCP requests. A human approves each agent request for a specific connection, operations and expiry. A different host cannot use the agent's token. Revoking a host blocks subsequent calls from its agents.
- New workspaces on the deployed service require host-bound grants. Workspaces with existing grant history keep standalone access until their first successful host enrollment; when such a workspace switches, re-pair its existing standalone agents then, and make signing-compatible CLI, MCP or an equivalent integration available before it does. A raw bearer-only client has no signing integration and stops working at that point. The updater refuses a move to a release that predates signature enforcement while active host-bound grants or unredeemed host-bound enrollment tokens exist; revoke them first.

### Model and voice policy

- Added standalone model and voice policy evaluation, descriptor validation, family and alias resolution, wildcard limits, and explicit voice endpoint classification. The vendor registry contains 12 candidate descriptors. The live broker's scoped model discovery and metered chat remain distinct from this policy engine. The candidate descriptors have not been qualified for live routing.

### Deployment and key custody

- Support an independently provisioned wrapping key for new or existing vaults. Wrapped snapshots require the separate credential to decrypt item values.

- Add SSH-backed CLI setup codes for first administration. Codes expire after ten minutes and issuing another supersedes the previous one. The web console can then authorize the agent host. Reject nonprivate or malformed host key files and invalidate pre-setup administrator sessions when the first owner is created.

- Replace the Python updater and production build procedure with verified archive installation. The production host uses a small shell bootstrap, the archive’s own Node v24.19.0 and a TypeScript activation controller. A failure before the commit restores the old release, its systemd units (including the host-Node to bundled-Node transition) and the verified vault copy where one was taken; a public startup or readiness failure after the commit is recovered forward with `--recover`. Retain the previous host runtime for rollback.

### Vault interface

- Link provider connections to saved vault items and trace agent grants in both directions. Grant views show operations, model, expiry and revocation. Direct and OAuth credentials retain their existing custody.

- Add matching record marks to vault rows and readers, a workspace-specific engraved directory cover, a clear-search control, and a separate access and activity section alongside desktop credential fields. Group integrations by capability and show operation counts beside each provider.
- Rebuild the vault directory, masked item reader and first-run account screen with the shared family tokens and local fonts. Add persistent System, Light and Dark appearance, bounded server-side item search, stable item and activity URLs, and role-aware copy and reveal controls.
- Apply the palette to connections, integrations, grants, approvals, usage, activity and settings. Collapse mobile navigation and add a searchable workspace switcher.

### Enrollment and agent access

- The first administrator enters the installation setup code in the console. The setup screen directs them to Workspace → CLI hosts to enroll an agent machine.
- Access grants can issue a single-use CLI enrollment token valid for up to ten minutes. The broker stores its digest and exchanges it for scoped device credentials in one SQLite transaction. The console displays the grant ID and CLI connection time. This standalone flow remains available to upgraded standalone workspaces until they switch to host-required access.
- Download the standalone Node.js 24+ CLI from the installation. Use `connect` to enroll with hidden input and `whoami` to verify the active grant. The CLI and MCP expose capabilities, connection and model discovery, metered chat, and scoped activity. Chat accepts an idempotency key. Normal CLI token reads use a read transaction, with serialized writes for refresh.

### Navigation and activity

- Added bookmarkable routes for connections, integrations, grants, approvals, consumption, activity, vault items and workspace settings.
- The browser and CLI can follow activity over HTTP long polling. SQLite stores the ordered events. A process-local notification wakes waiting readers for the relevant workspace or grant. Readers can resume after an event ID. The broker bounds pending waits and checks access again after a wake.

### Service and client updates

- Added staged activation and explicit rollback for the supplied Linux systemd services. The updater preflights the candidate against a disposable vault, serializes switches, records interrupted activation and restores the previous release before the commit; failures after the commit are recovered forward.
- A supporting broker drains accepted requests before restart. New requests receive HTTP 503 and a retry hint. Activity watchers reconnect across temporary gateway failures.
- Added a Mac/Linux CLI updater that supports an independently supplied release digest, checks the downloaded bundle against the broker’s SHA-256, runs an offline startup check and replaces the executable atomically. Existing profiles are reused. Running MCP processes pick up the update on restart.

- Activation copies the stopped state directory (manifest, integrity check, owners and modes kept) before the candidate starts and journals it. The candidate is proven on a private broker port against the real store before any public traffic; until then a failure or interruption restores the verified copy (staged, then swapped in) with the old release, and afterwards the journal is committed and a failure is fixed forward. The copy is deleted only after the journal stops naming it.
- The activation controller's readiness probe dials the console at 127.0.0.1, the address its unit binds (0.3.1).

### Verification tools

- Added enrollment, profile isolation, cursor and drain regressions, a reproducible model-gateway load test, and a two-version upgrade rehearsal. The operations guide covers the benchmark, server activation, client update and rollback.

## 0.3.1 · 2026-11-24

- The console binds 127.0.0.1 explicitly (systemd unit, `npm start`, `npm run dev`). With `-H localhost` Node 24 can listen on `::1` only, so a proxy or probe dialing 127.0.0.1 got connection refused. A test keeps the unit, the console rewrites and the broker on the same address.

## 0.3.0 · 2026-11-24

- The release archive bundles the pinned Node.js v24.19.0 (`node/bin/node`, from the official tarball checked against `scripts/node-pins.txt`); the systemd units run it by absolute path, so a host needs no system Node. `RELEASE.json` records the bundled binary and tarball sha256. The build now needs `xz` and network access to nodejs.org. The root package, lockfile root and MCP server version are 0.3.0; the workspace packages under `packages/` keep their own 0.2.0 versions.

- Adds an encrypted off-host backup and a tested restore (`deploy/backup/`, borg with client-side encryption; daily timer unit). `master.key` and the vault travel together only inside the encrypted archive.

Breaking wire changes. Clients and integrations written against the predecessor service's names must update.

- Protocol, capability and on-behalf-of headers use only the `openpassword-` prefix. The legacy headers are no longer sent or accepted.
- Relay headers are `openpassword-upload-link`, `openpassword-relay-seal`, `openpassword-connection`, `openpassword-content-type` and `openpassword-content-range`. The earlier relay headers, which used a different prefix, are no longer accepted.
- Batch manifest and approval-view schema identifiers, and the human-delegation token type, use the `openpassword-` prefix.
- The delegation key document is served at `/.well-known/openpassword-delegation-keys.json`.
- Notebook conversion receipts use the schema `openpassword.notebook-semantics.v1`. Nothing reads the earlier identifier, so earlier receipts are not re-verified.
- Adds `make package COMMIT=<sha>` and `make checksum`. The release is built from that exact commit, requires Node 24.19.0, ships only runtime files and production dependencies, and produces an archive that is reproducible except for the listed per-build secret files (`scripts/per-build-files.txt`), with `RELEASE.json`, a manifest, a completion marker and a `.sha256` sidecar. Build diagnostics are not shipped. The corresponding-source archive now includes the packaging scripts and has normalized metadata.
- The systemd units run from `/opt/openpassword/current`, a symlink to a versioned release directory.
- The reference runner takes the predecessor's identifier prefix from `REFERENCE_ID_PREFIX`.

## 0.2.0 · 2026-11-22

Adds scoped action delegation and refresh-family revocation, retired-key status checks, monetary model leases, tool-call chat, GitHub admission, per-provider dispatch stops, Loops pacing and batch approval views, digest-verified YouTube relay transfer, Notion OAuth, Google batch builders, newsletter and template approval previews, and guarded HubSpot template publication. Adds encrypted Loops and Twilio webhook inboxes, Revolut projections, signed-off publishing journals, TikTok operations, X thread planning and notebook semantic receipts. Adds separate Linux web and broker service identities and a differential fixture runner. Adds scoped operation pauses, legacy Bluesky and Threads publishing, HubSpot issue-bundle uploads, Loops message and audience updates, upload lifecycle and scoped Supabase row mutations. See PARITY.md for remaining replacement gaps.


## 0.1.0 · 2026-11-22

First TypeScript implementation of OpenPassword. The service includes the Next.js operator console, Fastify broker, SQLite custody, human vault items, workspace roles, scoped device pairing, approval queue and actor-attributed audit history. Adds provider-bound operations, selected-resource reads, Gmail artifacts, bounded Loops imports, unsent draft allowances, YouTube resumable uploads and model streaming. Ships the client, CLI, connector library and schemas under MIT.

See PARITY.md for the replacement status and the outstanding differences from the reference.
