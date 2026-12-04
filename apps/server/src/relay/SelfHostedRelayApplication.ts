// @effect-diagnostics-next-line nodeBuiltinImport:off -- Node's HTTP server is the listener boundary.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The remote management listener terminates TLS.
import * as NodeHttps from "node:https";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import type {
  SelfHostedRelayId,
  SelfHostedRelaySessionCredential,
} from "@t3tools/contracts/selfHostedRelay";
import * as RelayActivity from "@t3tools/relay-core/RelayActivity";
import * as RelayDiagnostics from "@t3tools/relay-core/RelayDiagnostics";
import * as RelayDirectory from "@t3tools/relay-core/RelayDirectory";
import * as RelayForwarding from "@t3tools/relay-core/RelayForwarding";
import * as RelayHookIngress from "@t3tools/relay-core/RelayHookIngress";
import * as RelayHookStore from "@t3tools/relay-core/RelayHookStore";
import * as RelayNotifications from "@t3tools/relay-core/RelayNotifications";
import * as RelayPush from "@t3tools/relay-core/RelayPush";
import {
  RelayRuntime,
  RelayStorageError,
  relayRuntimeLayer,
} from "@t3tools/relay-core/RelayRuntime";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import type * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import { HttpMiddleware, HttpRouter, HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Queue from "effect/Queue";

import { openRelayHomeOriginRegistry } from "./RelayOriginRegistry.ts";
import * as SelfHostedRelayActivityHttp from "./SelfHostedRelayActivityHttp.ts";
import * as SelfHostedRelayBackupHttp from "./SelfHostedRelayBackupHttp.ts";
import * as SelfHostedRelayCrashReportsHttp from "./SelfHostedRelayCrashReportsHttp.ts";
import * as SelfHostedRelayBrowserAdmission from "./SelfHostedRelayBrowserAdmission.ts";
import * as SelfHostedRelayHookDelivery from "./SelfHostedRelayHookDelivery.ts";
import * as SelfHostedRelayHookIngress from "./SelfHostedRelayHookIngress.ts";
import * as SelfHostedRelayIngress from "./SelfHostedRelayIngress.ts";
import * as SelfHostedRelayNotificationsHttp from "./SelfHostedRelayNotificationsHttp.ts";
import * as SelfHostedRelayPublisherHttp from "./SelfHostedRelayPublisherHttp.ts";
import * as SelfHostedRelayPushConfig from "./SelfHostedRelayPushConfig.ts";
import * as SelfHostedRelayPushHttp from "./SelfHostedRelayPushHttp.ts";
import {
  loadSelfHostedRelayForwardingConfig,
  SelfHostedRelayConfigError,
  type SelfHostedRelayForwardingConfig,
} from "./SelfHostedRelayForwardingConfig.ts";
import * as SelfHostedRelayDirectoryHttp from "./SelfHostedRelayDirectoryHttp.ts";
import * as SelfHostedRelayHttp from "./SelfHostedRelayHttp.ts";

const host = "127.0.0.1";

// Remote devices call the TLS listener cross-origin with bearer credentials only.
const remoteManagementMiddleware = (authority: string) =>
  Layer.mergeAll(
    HttpRouter.cors({ allowedHeaders: ["authorization", "content-type"], maxAge: 600 }),
    HttpRouter.middleware(
      (effect) => Effect.provideService(effect, SelfHostedRelayHttp.ManagementAuthority, authority),
      { global: true },
    ),
  );

const layerRoutes = (
  onHookPolicyChanged?: Effect.Effect<void>,
  authority?: string,
  pairingOrigin?: string,
) =>
  HttpRouter.serve(
    Layer.mergeAll(
      SelfHostedRelayHttp.layer(onHookPolicyChanged, pairingOrigin),
      SelfHostedRelayDirectoryHttp.layer,
      SelfHostedRelayActivityHttp.layer,
      SelfHostedRelayNotificationsHttp.layer,
      SelfHostedRelayPushHttp.layer,
      SelfHostedRelayCrashReportsHttp.layer,
      SelfHostedRelayBackupHttp.layer,
      authority === undefined ? Layer.empty : remoteManagementMiddleware(authority),
    ),
    {
      disableLogger: true,
      disableListenLog: true,
      routerConfig: { maxParamLength: 1200 },
    },
  ).pipe(Layer.provide(Layer.succeed(HttpMiddleware.TracerDisabledWhen, () => true)));

/**
 * Tells the hosting environment where its relay listens, with a way to bootstrap the owner that
 * the environment uses only when it holds no relay link yet.
 */
type OnListening = (
  relay: {
    readonly origin: string;
    readonly relayId: SelfHostedRelayId;
    readonly state: "uninitialized" | "ready";
  },
  bootstrapOwner: Effect.Effect<SelfHostedRelaySessionCredential, Error>,
) => Effect.Effect<void>;

const reportListening = Effect.fn("SelfHostedRelayApplication.reportListening")(function* (
  onListening?: OnListening,
) {
  const relay = yield* RelayRuntime;
  const { address } = yield* HttpServer.HttpServer;
  const { relayId, state } = yield* relay.localStatus();
  const origin = `http://${NetAddress.formatSocketAddress(address)}`;
  yield* Effect.logInfo(`Self-hosted relay listening at ${origin}`).pipe(
    Effect.annotateLogs({ relayId, state }),
  );
  yield* onListening?.({ origin, relayId, state }, relay.bootstrapOwner()) ?? Effect.void;
});

const listenerLayer = (
  makeServer: () => NodeHttp.Server,
  listen: { readonly host: string; readonly port: number },
) =>
  Layer.unwrap(
    Effect.acquireRelease(Effect.sync(makeServer), (server) =>
      Effect.sync(() => server.closeAllConnections()),
    ).pipe(
      Effect.map((server) =>
        NodeHttpServer.layerServer(() => server, { ...listen, gracefulShutdownTimeout: 1_000 }),
      ),
    ),
  );

const managementLayer = (
  port: number,
  onHookPolicyChanged?: Effect.Effect<void>,
  onListening?: OnListening,
  pairingOrigin?: string,
) =>
  Layer.effectDiscard(reportListening(onListening)).pipe(
    Layer.provide(layerRoutes(onHookPolicyChanged, undefined, pairingOrigin)),
    Layer.provide(
      listenerLayer(() => NodeHttp.createServer({ requestTimeout: 15_000 }), { host, port }),
    ),
  );

const remoteManagementLayer = (
  config: NonNullable<SelfHostedRelayForwardingConfig["management"]>,
  onHookPolicyChanged?: Effect.Effect<void>,
) =>
  Layer.effectDiscard(
    Effect.logInfo(`Self-hosted relay management listening at ${config.origin}`),
  ).pipe(
    Layer.provide(layerRoutes(onHookPolicyChanged, new URL(config.origin).host, config.origin)),
    Layer.provide(
      listenerLayer(
        () =>
          NodeHttps.createServer({
            cert: config.cert,
            key: config.key,
            minVersion: "TLSv1.2",
            requestTimeout: 15_000,
          }),
        config.listen,
      ),
    ),
  );

const startHooks = Effect.fn("SelfHostedRelayApplication.startHooks")(function* (
  config: NonNullable<SelfHostedRelayForwardingConfig["hookIngress"]>,
  bindings: readonly RelayForwarding.RelayForwardingBinding[],
) {
  const relay = yield* RelayRuntime;
  const forwarding = yield* RelayForwarding.RelayForwarding;
  const crypto = yield* Effect.context<Digest.Digest | Signature.Signature>();
  const byEnvironment = new Map(bindings.map((binding) => [binding.environmentId, binding]));
  const wakeups = yield* Queue.sliding<void>(1);
  const notify = Queue.offer(wakeups, undefined).pipe(Effect.asVoid);
  const hookServices = yield* Layer.build(
    RelayHookIngress.layer({
      resolvePolicy: (target) => {
        const binding = byEnvironment.get(target.environmentId);
        if (!binding || SelfHostedRelayIngress.originAdmission(binding) !== "active") {
          return Effect.succeed(null);
        }
        return relay.authorizeHook(target).pipe(
          Effect.catchTags({
            RelayAccessDeniedError: () => Effect.succeed(null),
            RelayAuthenticationError: () => Effect.succeed(null),
            RelayInputError: () => Effect.succeed(null),
            RelayRuntimeStateError: (cause) =>
              Effect.fail(new RelayStorageError({ reason: "io", cause })),
          }),
        );
      },
      deliver: (delivery, signal) =>
        SelfHostedRelayHookDelivery.deliver(config.signingKey, delivery, signal).pipe(
          Effect.provideService(RelayForwarding.RelayForwarding, forwarding),
          Effect.provideContext(crypto),
        ),
    }).pipe(Layer.provide(RelayHookStore.layer)),
  );
  const ingress = yield* RelayHookIngress.RelayHookIngress.pipe(
    Effect.provideContext(hookServices),
  );
  const waitForWork = Queue.take(wakeups);
  const sweep = Effect.gen(function* () {
    const next = yield* ingress.dispatchDue().pipe(
      Effect.catchTags({
        RelayStorageError: ({ reason }) =>
          Effect.logWarning("Held webhook dispatch unavailable", { reason }).pipe(
            Effect.andThen(Clock.currentTimeMillis),
            Effect.map((now) => now + 10_000),
          ),
      }),
    );
    if (next === null) return yield* waitForWork;
    const now = yield* Clock.currentTimeMillis;
    yield* waitForWork.pipe(Effect.timeoutOption(Math.max(1, next - now)));
  });
  yield* Effect.forkScoped(Effect.forever(sweep));
  yield* SelfHostedRelayHookIngress.start(config, notify).pipe(Effect.provideContext(hookServices));
  return notify;
}, Effect.provide(NodeCrypto.layer));

export const layer = (options: {
  readonly homeDirectory: string;
  readonly port: number;
  readonly forwardingConfigPath?: string;
  readonly pushConfigPath?: string;
  readonly onListening?: OnListening;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const pushConfig =
        options.pushConfigPath === undefined
          ? undefined
          : yield* SelfHostedRelayPushConfig.loadSelfHostedRelayPushConfig(options.pushConfigPath);
      let registry: ReturnType<typeof openRelayHomeOriginRegistry>;
      const runtime = yield* Layer.build(
        relayRuntimeLayer({
          homeDirectory: options.homeDirectory,
          beforeEnvironmentRevoke: (environmentId) =>
            Effect.try({
              try: () => registry?.retireEnvironment(environmentId),
              catch: (cause) => new RelayStorageError({ reason: "io", cause }),
            }),
        }),
      );
      // The runtime holds the home lock until after the authority and all listeners close.
      registry = yield* Effect.acquireRelease(
        Effect.try({
          try: () => openRelayHomeOriginRegistry(options.homeDirectory),
          catch: (cause) => new RelayStorageError({ reason: "io", cause }),
        }),
        (authority) => Effect.sync(() => authority?.[Symbol.dispose]()),
      );
      const diagnostics = yield* Layer.build(RelayDiagnostics.layer).pipe(
        Effect.provideContext(runtime),
      );
      const onDiagnostic = yield* RelayDiagnostics.makeActivitySink().pipe(
        Effect.provideContext(diagnostics),
      );
      const activity = yield* Layer.build(RelayActivity.layerWith({ onDiagnostic })).pipe(
        Effect.provideContext(runtime),
      );
      const notifications = yield* Layer.build(
        RelayNotifications.layer.pipe(
          Layer.provide(SelfHostedRelayNotificationsHttp.transportLayer),
        ),
      ).pipe(
        Effect.provideContext(runtime),
        Effect.provideContext(diagnostics),
        Effect.provideContext(activity),
      );
      // Without provider credentials, device tokens are still stored and status reads unconfigured.
      const push =
        pushConfig === undefined
          ? Context.empty()
          : yield* Layer.build(
              RelayPush.layer.pipe(
                Layer.provide(SelfHostedRelayPushConfig.transportLayer(pushConfig)),
                // APNs requires HTTP/2.
                Layer.provide(NodeHttpClient.layerUndiciOptions({ allowH2: true })),
              ),
            ).pipe(
              Effect.provideContext(runtime),
              Effect.provideContext(diagnostics),
              Effect.provideContext(activity),
            );
      let notifyHooks: Effect.Effect<void> | undefined;
      let remoteManagement: SelfHostedRelayForwardingConfig["management"];
      if (options.forwardingConfigPath !== undefined) {
        const config = yield* loadSelfHostedRelayForwardingConfig(options.forwardingConfigPath);
        remoteManagement = config.management;
        if (registry === undefined) return yield* new SelfHostedRelayConfigError();
        const authority = registry;
        const hookOrigin = config.hookIngress?.origin;
        if (hookOrigin !== undefined) {
          yield* Effect.try({
            try: () => {
              if (authority.lookup(hookOrigin).status !== "unknown") {
                throw new SelfHostedRelayConfigError();
              }
            },
            catch: () => new SelfHostedRelayConfigError(),
          });
        }
        const bindings = yield* Effect.try({
          try: () =>
            config.bindings.map((binding) => {
              const admission = () => {
                const record = authority.lookup(binding.publicOrigin);
                return record.status !== "unknown" && record.environmentId === binding.environmentId
                  ? record.status
                  : "unknown";
              };
              if (admission() === "unknown") throw new SelfHostedRelayConfigError();
              return { ...binding, admission };
            }),
          catch: () => new SelfHostedRelayConfigError(),
        });
        const forwarding = yield* Layer.build(RelayForwarding.layer(bindings)).pipe(
          Effect.provideContext(runtime),
        );
        if (config.hookIngress !== undefined) {
          notifyHooks = yield* startHooks(config.hookIngress, bindings).pipe(
            Effect.provideContext(forwarding),
            Effect.provideContext(runtime),
          );
        }
        yield* SelfHostedRelayPublisherHttp.start(config.control, bindings, notifyHooks).pipe(
          Effect.provideContext(forwarding),
          Effect.provideContext(activity),
        );
        const browserAdmission = yield* Layer.build(SelfHostedRelayBrowserAdmission.layer).pipe(
          Effect.provideContext(runtime),
        );
        yield* SelfHostedRelayIngress.start(config.ingress, bindings).pipe(
          Effect.provideContext(forwarding),
          Effect.provideContext(browserAdmission),
        );
      }
      return Layer.mergeAll(
        managementLayer(options.port, notifyHooks, options.onListening, remoteManagement?.origin),
        remoteManagement === undefined
          ? Layer.empty
          : remoteManagementLayer(remoteManagement, notifyHooks),
      ).pipe(
        Layer.provide(
          RelayDirectory.layer.pipe(
            Layer.provideMerge(
              Layer.succeedContext(
                Context.merge(
                  runtime,
                  Context.merge(
                    diagnostics,
                    Context.merge(
                      activity,
                      Context.merge(
                        notifications,
                        Context.add(push, SelfHostedRelayBackupHttp.BackupConfig, {
                          ...(options.forwardingConfigPath === undefined
                            ? {}
                            : { forwardingConfigPath: options.forwardingConfigPath }),
                          ...(options.pushConfigPath === undefined
                            ? {}
                            : { pushConfigPath: options.pushConfigPath }),
                        }),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    }),
  );

/**
 * The relay inside a T3 server: a home that moved away or waits for recovery activation disables
 * only the relay, never the server hosting it.
 */
export const layerHosted = (options: Parameters<typeof layer>[0]) =>
  layer(options).pipe(
    Layer.catchTag("RelayStorageError", (error) =>
      error.reason === "moved" || error.reason === "recovery-pending"
        ? Layer.effectDiscard(
            Effect.logWarning(
              error.reason === "moved"
                ? "Self-hosted relay disabled: it moved to another installation"
                : "Self-hosted relay disabled: run `xcode-cli relay recovery activate` to finish its restore",
            ),
          )
        : Layer.effectDiscard(Effect.fail(error)),
    ),
  );
