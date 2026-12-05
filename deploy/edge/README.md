# Edge templates

Starting points for putting a TLS reverse proxy in front of a systemd installation. They are templates: read them,
replace the example names, and check the result with your own tools.

| File | What it is |
| --- | --- |
| `Caddyfile` | One Caddy site that forwards to the console on `127.0.0.1:3000` |
| `caddy-wait-for-interface.conf` | systemd drop-in: Caddy waits for a late network interface at boot |
| `network-policy.example.hujson` | Example Tailscale policy for an installation reachable only over your private network |

## Use

Use Caddy 2.5 or later: from that version it replaces an `X-Forwarded-For` header sent by an untrusted client, which
the per-address limits rely on.

On the server, as the administrator with sudo:

1. Copy `Caddyfile` to `/etc/caddy/Caddyfile` (merge it if you already have sites) and replace `vault.example.com`.
2. Run `caddy validate --config /etc/caddy/Caddyfile`, then `systemctl restart caddy`.
3. In a broker unit drop-in (`systemctl edit openpassword-broker`) set
   `OPENPASSWORD_WEB_ORIGIN=https://vault.example.com` and, for a proxy on the same host,
   `OPENPASSWORD_TRUST_PROXY=127.0.0.1`. See "Request limits" in `docs/operations.md`. Restart both OpenPassword
   units.
4. Keep ports 3000 and 4141 closed to other machines; both services listen on loopback.

`admin off` disables Caddy's local admin endpoint, so `caddy reload` does not work: restart the unit instead, or remove
the line.

Keep the proxy's response timeout above 20 seconds.

## Private network policy

Adding `network-policy.example.hujson` to an existing Tailscale policy restricts nothing by itself. Tailscale starts a
tailnet with an allow-all rule, and `grants` and legacy `acls` rules are additive.

1. Review every existing rule whose destination matches the OpenPassword host (`*`, its tag, its owner, its address or
   a group that covers it). Remove or narrow each one.
2. Add the fragment, keeping its `tests`. Extend the `deny` tests with your own users, groups and tags that must not
   reach the host.
3. After saving, check from an authorized machine that HTTPS connects, and from a machine that is not authorized that
   neither port 443 nor port 22 does.

See https://tailscale.com/docs/reference/examples/acls and
https://tailscale.com/docs/features/access-control/grants/grants-explained.

## What is tested and what is not

`tests/edge-templates.test.ts` checks that the Caddy site forwards to the console unit's port, that the policy example
parses and names only SSH and HTTPS ports, and that the boot wait's shell loop succeeds or fails with stand-ins for
`ip` and `sleep`.

Not tested: `caddy validate` or a running Caddy with this file, certificate issuance, the drop-in under systemd on a
real boot, the policy in a Tailscale account, and the request path from a browser through this proxy to the console
and broker.
