# Self-hosted relay

The relay is a single-owner service in
[relay-core](../../packages/relay-core/src/RelayRuntime.ts). One runtime serves
both shapes: embedded in a T3 server (`--relay`) and standalone
(`xcode-cli relay serve`), which opens no environment database and starts no
providers. Setup lives in the [user guide](../user/self-hosted-relay.md).

## A relay grant is never environment authority

Relay grants and environment sessions are separate audiences. A relay grant
lets a principal discover, forward to, publish for, or administer the relay
within its scope; it grants nothing at an environment. Forwarded traffic still
carries the destination's own session or peer grant, and the destination
checks it. Revoking a relay grant closes relayed streams but leaves direct
sessions alone; revoking at the destination ends both routes.

Administration from Settings goes through the environment, which keeps a relay
grant in its secret store ([SelfHostedRelayAdmin](../../apps/server/src/relay/SelfHostedRelayAdmin.ts)).
A caller needs the local scope (`relay:read`, `relay:write`, `access:write` for
owner-level writes, and `relay:configure` to link or unlink a relay) and the
relay grant must allow the operation. Local
delegation cannot widen a relay grant. The embedded relay bootstraps its owner
into the hosting environment once, so that link cannot be unlinked while the
relay runs there.

Guest links and public MCP / OAuth endpoints are the two exceptions to needing a
relay grant. For guests, the ingress forwards a fixed allowlist
(`isGuestLinkRequest` in
[RelayForwarding](../../packages/relay-core/src/RelayForwarding.ts): the guest
page, `/assets/*` without source maps, the icons the page links, and
`/api/guest/*`) with no relay credential, still subject to the origin's
admission, the environment's forwarding switch, and its per-environment
`guestAccessEnabled` switch (off by default; turning it off aborts only guest
streams). For external MCP apps (ChatGPT, Claude, etc.), `isPublicMcpRequest`
forwards `/mcp`, `/connect-agent`, `/oauth/mcp/*`, and `/.well-known/oauth-*`
through the same bounded unauthenticated slot pool while forwarding is on; the
environment checks the OAuth token or approval code itself. Widening either list
exposes environment routes to anyone who can reach the origin. The relay filters
assets rather than the environment because only the relay knows a request
carried no grant, and the Vite manifest the environment reads omits chunks that
workers load (Shiki grammars, for one).

Anonymous guests must not starve granted traffic on the shared tunnel. The edge
caps guest exchanges at a quarter of its slots, closes a guest exchange idle
for 30 s (guest streams heartbeat every 20 s), and the direct TLS ingress caps
guest exchanges per client address. Behind a proxy every peer is the proxy, so
per-client limits belong on the proxy.

An ingress behind a TLS-terminating proxy trusts the `Host` header in place of
SNI, so it only listens on loopback or private addresses, and the relay never
reads `X-Forwarded-*`. It also trusts every peer that reaches the listener, so
proxy-side controls (Cloudflare Access, WAF rules, IP allowlists) do not
protect it: the listener must be on loopback or a network only the proxy can
reach, or set `trustedProxies` to refuse other peers. Private ranges include
LANs, tailnets and carrier-grade NAT.

## Learned routes do not borrow credentials until verified

A directory entry or advertised address is a candidate, not an identity. A
route may carry a saved credential only after the environment's identity is
proven on the same connection that sends it: a pinned TLS key for native and
Node clients, or an operator-bound HTTPS origin for browsers
([verifiedRoute](../../packages/client-runtime/src/connection/verifiedRoute.ts),
[PeerVerifiedTransport](../../apps/server/src/peer/PeerVerifiedTransport.ts)). A
signed preflight followed by a separate connection is not proof. Failover never
replays a mutation without a durable idempotency key, and a generic 404 from a
peer is reported as an unknown outcome.

A relayed browser origin belongs to one environment for its lifetime. The
origin registry is separate from the relay database and outside a move's
freeze; retirement tombstones an origin, and a restored or stale backup cannot
reactivate or reassign it.

## Webhook holds acknowledge only durable work

Public hook ingress is its own listener and serves only exposed hooks. The
relay forwards exact request bytes with a proof bound to the relay, environment,
hook, delivery id, receive time, method, path, body digest and signed headers;
invalid proof on that path is terminal and never becomes a direct request. A
hold is acknowledged only after a synced SQLite commit, and the environment
commits its admission receipt and runnable work together before answering, so a
lost reply replays the original outcome instead of running twice.

## Moves fence the source

A move freezes every covered mutation from export through shutdown. Finalize
runs offline on the source and signs a receipt over the move nonce, archive
digest and one destination activation key; the destination must prove that key,
so a copied archive cannot activate elsewhere
([RelayMove](../../packages/relay-core/src/RelayMove.ts)). A finalized source
never restarts. A disaster-recovery restore stays inactive until the owner
activates it, which rotates every credential, because a stale snapshot cannot
prove revocations made after it.
