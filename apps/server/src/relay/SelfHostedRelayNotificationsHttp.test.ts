// @effect-diagnostics nodeBuiltinImport:off -- Each relay writer uses a disposable directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, SECRET_REDACTED } from "@t3tools/contracts";
import { RelayActivity } from "@t3tools/relay-core/RelayActivity";
import * as RelayDiagnostics from "@t3tools/relay-core/RelayDiagnostics";
import * as RelayNotifications from "@t3tools/relay-core/RelayNotifications";
import { RelayRuntime, relayRuntimeLayer } from "@t3tools/relay-core/RelayRuntime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as SelfHostedRelayNotificationsHttp from "./SelfHostedRelayNotificationsHttp.ts";

const path = "/api/self-hosted-relay/v1";
const environmentA = EnvironmentId.make("environment-a");
const destination = {
  id: "hooks",
  name: "Hooks",
  kind: "generic-webhook",
  enabled: true,
  webhookUrl: "https://hooks.example/secret-path",
  signingKey: "signing-secret",
  environments: { kind: "selected", environmentIds: [environmentA] },
} as const;

const setup = Effect.fn("SelfHostedRelayNotificationsHttpTest.setup")(function* () {
  const homeDirectory = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-relay-notify-http-"))),
    (home) => Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
  );
  const services = RelayNotifications.layer.pipe(
    Layer.provideMerge(RelayDiagnostics.layer),
    Layer.provideMerge(
      Layer.succeed(
        RelayActivity,
        RelayActivity.of({
          authorizePublisher: () => Effect.die("unused"),
          openPublisher: () => Effect.die("unused"),
          view: () => Effect.die("unused"),
          changes: Stream.never,
          subscribeChanges: Effect.die("unused"),
          occurrences: Stream.never,
          isCurrent: () => true,
          rows: () => [],
          hasSnapshot: () => false,
        }),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(
        RelayNotifications.RelayNotificationTransport,
        RelayNotifications.RelayNotificationTransport.of({ send: () => Effect.void }),
      ),
    ),
    Layer.provideMerge(relayRuntimeLayer({ homeDirectory })),
  );
  const context = yield* Layer.build(
    HttpRouter.serve(SelfHostedRelayNotificationsHttp.layer, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provideMerge(services)),
  );
  const relay = Context.get(context, RelayRuntime);
  const owner = yield* relay.bootstrapOwner();
  yield* relay.enrollEnvironment(owner.credential, {
    version: 1,
    environmentId: environmentA,
    name: "Env A",
  });
  const pairing = yield* relay.issuePairing(owner.credential, {
    version: 1,
    subject: { kind: "operator" },
    scope: {
      permissions: ["status.read"],
      environments: { kind: "selected", environmentIds: [environmentA] },
    },
    expiresAt: "2099-01-01T00:00:00.000Z",
  });
  const reader = yield* relay.redeemPairing(pairing.credential);
  const client = Context.get(context, HttpClient.HttpClient);
  const send = Effect.fn("SelfHostedRelayNotificationsHttpTest.send")(function* (
    request: HttpClientRequest.HttpClientRequest,
    credential: string | null = owner.credential,
  ) {
    const response = yield* client.execute(
      credential === null ? request : HttpClientRequest.bearerToken(request, credential),
    );
    const text = yield* response.text;
    return { status: response.status, body: text ? (JSON.parse(text) as unknown) : undefined };
  });
  return { send, reader };
});

it.effect("serves relay destination management, test sends and diagnostics", () =>
  Effect.gen(function* () {
    const { send, reader } = yield* setup();
    const put = (body: unknown, id = "hooks") =>
      HttpClientRequest.put(`${path}/notifications/destinations/${id}`).pipe(
        HttpClientRequest.bodyJsonUnsafe(body),
      );

    const saved = yield* send(put({ version: 1, destination }));
    assert.equal(saved.status, 200);
    assert.deepInclude(saved.body, { webhookUrl: SECRET_REDACTED, signingKey: SECRET_REDACTED });
    for (const body of [
      { version: 1, destination: { ...destination, id: "other" } },
      { version: 1, destination, extra: true },
    ]) {
      assert.deepEqual(yield* send(put(body)), {
        status: 400,
        body: { version: 1, error: "invalid_request" },
      });
    }
    assert.equal((yield* send(put({ version: 1, destination }), reader.credential)).status, 403);

    const list = HttpClientRequest.get(`${path}/notifications/destinations`);
    assert.equal((yield* send(list, null)).status, 401);
    const listed = yield* send(list, reader.credential);
    assert.equal(listed.status, 200);
    assert.notMatch(JSON.stringify(listed.body), /secret/u);

    const tested = yield* send(
      HttpClientRequest.post(`${path}/notifications/destinations/hooks/test`).pipe(
        HttpClientRequest.bodyJsonUnsafe({ version: 1, environmentId: environmentA }),
      ),
    );
    assert.deepEqual(tested, { status: 200, body: { status: "delivered" } });

    const history = yield* send(
      HttpClientRequest.get(`${path}/diagnostics?limit=1`),
      reader.credential,
    );
    assert.equal(history.status, 200);
    assert.deepInclude((history.body as { entries: ReadonlyArray<unknown> }).entries[0], {
      kind: "external.test.delivered",
      environmentId: environmentA,
      destinationId: "hooks",
    });
    for (const query of ["limit=0", "limit=x", "other=1"]) {
      assert.equal(
        (yield* send(HttpClientRequest.get(`${path}/diagnostics?${query}`))).status,
        400,
      );
    }

    const remove = HttpClientRequest.delete(`${path}/notifications/destinations/hooks`);
    assert.equal((yield* send(remove)).status, 204);
    assert.equal((yield* send(remove)).status, 400);
  }),
);
