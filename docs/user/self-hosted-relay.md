# Self-hosted relay

A relay is a small service you run for yourself. It lists your environments for
your phones and browsers, forwards traffic to environments they cannot reach
directly, sends push notifications, and gives webhook tasks a public URL. It
serves one owner. X Code still prefers a direct route when one answers, and
saved direct routes keep working while the relay is down.

The relay sees the traffic it forwards, so run it on a machine you trust.

## Choose where it runs

**Inside a T3 server.** Start the server with `--relay`:

```bash
xcode-cli serve --relay
```

For the [background service](./background-service.md), set
`T3CODE_RELAY_ENABLED=true` in `service.env` and run `xcode-cli service restart`. For
the desktop app, export the same variable in your shell profile on macOS and
Linux, or set it as a user environment variable on Windows, then restart the
app. The relay keeps its data in `relay` under the X Code home and runs only while
that server runs. `--relay-port` or `T3CODE_RELAY_PORT` picks its loopback port;
by default the system picks one. The server makes itself the relay's owner, so
**Settings → Relay** on that environment can administer it right away.

**On its own.** A standalone relay runs no agents and opens no environment
database, so it suits an always-on machine such as a small VPS or a home server:

```bash
xcode-cli relay bootstrap-owner --home-dir ~/t3-relay > owner.json
chmod 600 owner.json
xcode-cli relay serve --home-dir ~/t3-relay --port 8480
```

Run `bootstrap-owner` once, before the first `serve`, while the relay is
stopped. It prints the owner credential as JSON; keep it private. Commands that
open the relay home refuse while `serve` is running on it. Keep the relay home
readable only by its owner (`chmod 700`).

Run one copy of a relay at a time. To change machines, [move it](#move-a-relay).

## Administer a standalone relay from Settings

An environment administers a relay through a link it holds. For a standalone
relay, issue the first administrator pairing with the owner credential, on the
relay's machine:

```bash
OWNER=$(node -p 'require("./owner.json").credential')
curl -sS http://127.0.0.1:8480/api/self-hosted-relay/v1/pairings \
  -H "Authorization: Bearer $OWNER" -H 'Content-Type: application/json' \
  -d '{"version":1,"subject":{"kind":"operator"},"expiresAt":"2026-12-31T00:00:00Z",
       "scope":{"environments":{"kind":"all"},"permissions":["access.manage","status.read",
       "discovery.read","device.manageEntitlement","environment.enroll","environment.revoke",
       "settings.write","exposure.write"]}}'
```

Set `expiresAt` to a time shortly ahead. The response holds `relayId` and
`credential`, and a ready-made `link` when the relay has an HTTPS management
address. Otherwise build the link yourself:
`http://127.0.0.1:8480/#relay=<relayId>&pairing=<credential>`. An `http` link
works only for an environment on the same machine.

In that environment, open **Settings → Relay**, paste the link under **Link a
relay**, and choose **Link**. Add `backup.export` to the permissions if you want
to export backups from Settings. From then on, issue every other pairing from
**Settings → Relay → Relay access**.

## Make the relay reachable

On loopback alone, only that machine can use the relay. Phones, browsers and
other environments reach it through HTTPS listeners described in a forwarding
manifest. Pass it with `xcode-cli relay serve --forwarding-config <path>`, or set
`T3CODE_RELAY_FORWARDING_CONFIG=<path>` for a relay inside a T3 server, then
restart the relay.

```json
{
  "version": 1,
  "ingress": {
    "listen": { "host": "0.0.0.0", "port": 443 },
    "certificates": [
      {
        "serverNames": ["laptop.relay.example.com"],
        "certPath": "laptop.crt",
        "keyPath": "laptop.key"
      }
    ]
  },
  "control": {
    "listen": { "host": "100.64.0.10", "port": 8443 },
    "origin": "https://relay.example.ts.net:8443",
    "certPath": "relay.crt",
    "keyPath": "relay.key"
  },
  "management": {
    "listen": { "host": "100.64.0.10", "port": 8444 },
    "origin": "https://relay.example.ts.net:8444",
    "certPath": "relay.crt",
    "keyPath": "relay.key"
  },
  "hookIngress": {
    "listen": { "host": "0.0.0.0", "port": 8445 },
    "origin": "https://hooks.example.com:8445",
    "certPath": "hooks.crt",
    "keyPath": "hooks.key",
    "signingKeyPath": "hook-signing.key"
  },
  "bindings": [
    {
      "environmentId": "<environment id>",
      "publicOrigin": "https://laptop.relay.example.com",
      "canonicalOrigin": "https://laptop.example.ts.net",
      "environmentFingerprint": "<SHA-256 fingerprint of the environment's certificate>",
      "tunnelListen": { "host": "100.64.0.10", "port": 9443 },
      "tunnelCaPath": "tunnel-ca.crt",
      "tunnelCertPath": "tunnel.crt",
      "tunnelKeyPath": "tunnel.key"
    }
  ]
}
```

- `ingress` serves forwarded browser and app traffic, one HTTPS origin per
  environment.
- `control` is where enrolled environments connect to publish activity and
  open their tunnel.
- `management` is where devices pair and read the directory. Without it,
  pairing links only work on the relay's own machine.
- `hookIngress` is optional and serves only webhook tasks you expose. Leave it
  out to keep webhooks off the relay.
- Each entry in `bindings` gives one environment its public origin and the
  mutual TLS material for its outbound tunnel.

Relative paths resolve from the manifest's folder. Key files must be readable
only by the relay's user. Each environment also needs a connector manifest that
points at the relay's control and tunnel listeners; set its path in
`T3CODE_RELAY_CONNECTOR_CONFIG` for that environment's server. It names the
same environment ID and origins, pins the relay's certificate fingerprints, and
holds the environment's publisher credential: redeem an **Environment** pairing
from **Settings → Relay → Relay access** for that environment and save the
returned credential in the file it names. An environment's ID is in
`userdata/environment-id` under its X Code home.

Every public origin in `bindings` belongs to one environment for good. With the
relay stopped, reserve it first:

```bash
xcode-cli relay origin init --home-dir ~/t3-relay
xcode-cli relay origin register --home-dir ~/t3-relay \
  --origin https://laptop.relay.example.com --environment-id <environment id>
```

`xcode-cli relay origin retire` takes an origin out of service permanently; a retired
origin is never reused.

Before the relay forwards to an environment, an administrator enrolls it with
`POST /api/self-hosted-relay/v1/environments` and the body
`{"version":1,"environmentId":"<environment id>","name":"Laptop"}`, using a
credential with `environment.enroll`. Enrolled environments appear in
**Settings → Relay → Enrolled environments**, where **Forwarding** turns relay
traffic to each one off or on and **Revoke** removes it.

### TLS on a tailnet

On a tailnet, `tailscale cert <machine>.<tailnet>.ts.net` issues a certificate
that phones and browsers already trust. Use it for the `management` and
`control` listeners, with the `.ts.net` name as their origin. A tailnet
certificate does not make the relay reachable from the internet; a hosted
assistant or a webhook sender outside your tailnet needs a public DNS name and
certificate.

### Behind Cloudflare Tunnel or a reverse proxy

The `ingress` and `hookIngress` listeners can sit behind a proxy that terminates
TLS for your public domains. Replace their certificate paths with
`"behindProxy": true` and give each a loopback or private address:

```json
"ingress": {
  "listen": { "host": "127.0.0.1", "port": 8481 },
  "behindProxy": true
},
"hookIngress": {
  "listen": { "host": "127.0.0.1", "port": 8482 },
  "origin": "https://hooks.relay.example.com",
  "behindProxy": true,
  "signingKeyPath": "hook-signing.key"
}
```

The relay then speaks plain HTTP on those addresses and serves only the
configured origins (`bindings` on `ingress`, `origin` on `hookIngress`), matched
exactly against the request's `Host` header. Proxies must pass the original
`Host` through. The relay ignores `X-Forwarded-*` headers. A binding's
`publicOrigin` and `hookIngress.origin` no longer have to use the listener's
port, so standard HTTPS URLs (`https://laptop.relay.example.com`,
`https://hooks.relay.example.com`) work. The `control` and `management`
listeners keep their own TLS: environments pin the control certificate and open
their tunnel with mutual TLS, so they must reach those listeners directly, for
example over your tailnet.

With Cloudflare Tunnel, route each hostname to its listener in the `cloudflared`
config:

```yaml
ingress:
  - hostname: laptop.relay.example.com
    service: http://127.0.0.1:8481
  - hostname: hooks.relay.example.com
    service: http://127.0.0.1:8482
  - service: http_status:404
```

With Caddy, which keeps `Host` by default:

```
laptop.relay.example.com {
	reverse_proxy 127.0.0.1:8481
}
```

With nginx, pass `Host`, allow WebSocket upgrades, and turn off buffering so
guest pages stream:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

location / {
    proxy_pass http://127.0.0.1:8481;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_buffering off;
}
```

Bind the listener to loopback, or to a network only the proxy can reach. The
relay trusts every peer that connects to it, and controls you set at the proxy,
such as Cloudflare Access, a WAF or an IP allowlist, do not protect a listener
that others can reach directly. Private ranges are not always private: other
machines on your LAN, tailnet or a carrier-grade NAT (`100.64.0.0/10`) can
reach them. When the proxy runs on another machine, list its addresses in
`trustedProxies` and the relay closes connections from any other peer:

```json
"ingress": {
  "listen": { "host": "10.0.0.5", "port": 8481 },
  "behindProxy": true,
  "trustedProxies": ["10.0.0.2", "fd00:1::/64"]
}
```

Every request then comes from the proxy, so the relay cannot tell guests apart
and its per-address limit on [guest links](#guest-links) does not apply. Set
per-client rate or connection limits at the proxy instead.

## Pair devices, clients and environments

In **Settings → Relay → Relay access**, choose **Issue a pairing**, pick who it
is for, and choose how long the link stays valid (15 minutes to 7 days):

- **Device (phone or browser)** finds environments, gets their activity and
  push notifications, and reaches them through the relay.
- **Client** finds environments and reaches them through the relay, without
  activity or push.
- **Administrator** and **Read-only administrator** let another environment
  manage or view this relay.
- **Environment** lets an enrolled environment publish its activity and open
  its tunnel.

The link is shown once. Open it, or paste it under **Settings → Relay → This
device → Connect to a relay** on the phone, browser or desktop app that should
use it. Pairing with the relay does not sign in to any environment, so pair
each environment as well. **Grants** lists issued pairings and sessions, and
**Revoke** ends one. Revoking a relay grant closes its relayed sessions; a
direct session to an environment keeps working until you revoke it there.

A browser keeps its relay account only on an HTTPS page, so use the desktop app
or open X Code over HTTPS.

## Guest links

An environment with a connector manifest makes its [guest links](./guest-links.md)
on its `publicOrigin`. Guest access is off per environment by default on the
relay: turn on **Guest access** under **Settings → Relay → Enrolled
environments** for each environment that should serve guest links. The relay
then forwards a guest's page and guest requests to that environment without a
relay grant; the environment checks the link itself (including per-thread
read-only mode). Everything else on the origin still needs a relay grant. For
guests outside your network, give the binding a public domain, for example
[behind Cloudflare Tunnel](#behind-cloudflare-tunnel-or-a-reverse-proxy).
Turning **Guest access** or **Forwarding** off closes active guest streams;
turning **Guest access** off leaves your own relayed sessions running.

Guests share a quarter of an environment's relay connections, so they cannot
lock out your own devices, and one address can hold at most 8 guest requests at
a time. A guest request that stalls for 30 seconds, or takes more than a minute
to upload, is closed.

## Push notifications on phones

The relay sends iOS and Android push itself; no hosted service is involved. It
needs your provider credentials in a push manifest: an APNs key (`.p8`) from a
paid Apple Developer team and a Firebase service account. Pass the manifest with
`--push-config` or `T3CODE_RELAY_PUSH_CONFIG` and restart the relay. **Push
delivery** in **Settings → Relay** shows whether APNs and FCM are configured.

Apple and Google deliver only to apps signed for those credentials, so phones
need a build of the app made with your team and package IDs. See
[private mobile builds](../operations/private-mobile-builds.md) for the
manifest format and build inputs. A free Personal Team build pairs and connects
through the relay but cannot receive push or Live Activities. To choose what a
phone gets, see [mobile notifications](./mobile-notifications.md).

## Crash reports from phones

A phone paired as a device sends its JavaScript errors to this relay: the error
message, stack trace, app version and OS version. The relay keeps the newest 50
reports per phone, and 200 in all, for 30 days in its own database and lists
each upload as `crash_report.received` in **Relay history**. Nothing goes to the X Code team,
and native crashes are not captured. To stop sending, turn off **Send crash
reports** in the app's **Settings → Diagnostics**; unpairing the phone stops it
too.

## Public webhooks

A webhook task keeps its direct URL. The relay can add a public URL for it on
the `hookIngress` listener:

1. Turn on **Public URL through relay** in the task's editor under
   **Settings → Scheduled tasks**, then save.
2. In **Settings → Relay → Scheduled task public ingress**, turn on **Public**
   for the task. Its public URL appears there and in the task's editor.
3. Turn on **Hold while offline** to have the relay keep requests for up to 24
   hours while the environment is away.

The relay never checks the task's token or signature; the environment does. See
[webhook automations](./project-settings.md#webhook-automations) for the rest.

## Back up a relay

Export an encrypted archive of the stopped relay:

```bash
xcode-cli relay export --home-dir ~/t3-relay --out relay-backup.t3relay \
  --passphrase-file passphrase.txt \
  --forwarding-config forwarding.json --push-config push.json
```

The passphrase must be 12 to 1024 characters. Without `--passphrase-file`,
`export` reads it from standard input. The archive holds every grant,
enrollment, destination credential and held webhook, plus the manifests you
name and the key files they point to. It does not hold environment data. Keep
the passphrase apart from the archive. An administrator whose relay grant
includes `backup.export` can also download one from **Settings → Relay →
Relay backup** with **Export**.

## Restore after losing a relay

```bash
xcode-cli relay restore --home-dir ~/t3-relay-restored --archive relay-backup.t3relay
xcode-cli relay recovery activate --home-dir ~/t3-relay-restored > owner.json
```

`restore` needs a new, empty relay home and leaves the relay inactive. A backup
can be out of date, so `recovery activate` retires every credential from it and
prints a new owner credential. Then link an administrator again, re-pair
devices and environments, and save new publisher credentials. Held webhooks
that have not expired are delivered again.

## Move a relay

A move keeps the relay's identity, grants and pending work, so devices and
environments need no re-pairing. Stop the relay on the old machine (the source),
then:

```bash
# Source: freeze the relay and write a move archive.
xcode-cli relay move begin --home-dir ~/t3-relay --out relay-move.t3relay \
  --forwarding-config forwarding.json --push-config push.json
# Destination: stage it in a new, empty home. Save the printed JSON as request.json.
xcode-cli relay move stage --home-dir ~/t3-relay --archive relay-move.t3relay
# Source: fence it for this destination. Save the printed JSON as receipt.json.
xcode-cli relay move finalize --home-dir ~/t3-relay --request request.json
# Destination: verify the receipt and activate.
xcode-cli relay move activate --home-dir ~/t3-relay --receipt receipt.json
```

Then start the relay on the destination. A finalized source must stay stopped.
If the relay keeps its address, DNS, certificates and the public origins must
move with it. If the address changes, update the forwarding manifest and each
environment's connector manifest; devices accept the new address only after it
proves the same relay identity. Direct webhook URLs keep working either way.

### Roll back

Before `move finalize`, run `xcode-cli relay move abort --home-dir ~/t3-relay` on the
source to cancel the move and start the relay there again. After activation,
the old home cannot be restarted. To go back, move the relay again from the
destination to a new, empty home on the original machine. That carries over the
work the destination accepted, so nothing is dropped or run twice.

## Upgrading from T3 Connect

T3 Connect, its sign-in and its managed tunnel are gone. Updating X Code keeps
every saved environment:

- Environments with a direct route keep using it.
- An environment you reached only through T3 Connect shows **Needs re-pair** in
  **Settings → Environments**. Choose **Pair directly** to pair it over the LAN,
  Tailscale or another address, or **Use a relay** to reach it through your own
  relay.
- An older app still connects to an updated environment over direct routes.
  Update the app to use a relay.

Webhook tasks keep their direct URL. The old T3 Connect URL answers `410 Gone`
for requests that arrive after you update; the task editor shows the old URL
next to the current one until you update senders. Requests T3 Connect had
already accepted, including held ones, are still delivered for 25 hours after
the update.
