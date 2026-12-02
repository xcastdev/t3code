import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import * as PrimaryEnvironmentHttpClient from "../environments/primary/httpClient";
import * as PrimaryEnvironmentHttpLayer from "../environments/primary/httpLayer";

import * as ClientTracer from "../observability/clientTracer";
import {
  relayTelemetryEnabled,
  resolveRelayTracingConfig,
} from "../observability/relayTracingConfig";
import {
  fetchEnvironmentResource,
  openEnvironmentSocket,
} from "../connection/environmentTransport";

const layerWebCrypto = Layer.mergeAll(Digest.layerWebCrypto, Signature.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto),
);

// The shared connection layer still requires the hosted relay client. Nothing signs in to it,
// so it never dials and no request is ever signed.
const layerRetiredManagedRelay = ManagedRelay.layer({
  relayUrl: "http://relay.invalid",
  clientId: RelayWebClientId,
}).pipe(
  Layer.provideMerge(
    Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
      thumbprint: Effect.fail(
        new ManagedRelay.ManagedRelayDpopKeyLoadError({ keyStore: "indexed-db", cause: null }),
      ),
      createProof: Effect.fn("web.retiredManagedRelay.createProof")(function* ({ method, url }) {
        return yield* new ManagedRelay.ManagedRelayDpopProofCreationError({
          method,
          url,
          cause: null,
        });
      }),
    }),
  ),
);

const layerHttpClient = layerRemoteHttpClient(fetchEnvironmentResource);
const layerWebSocketConstructor = Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
  if (options !== undefined && typeof options !== "string" && !Array.isArray(options)) {
    throw new TypeError("WebSocket client options are not supported by the browser");
  }
  return openEnvironmentSocket(url, options);
});
const layerRelayTracing = RelayTracing.layer(
  resolveRelayTracingConfig(),
  {
    serviceName: "t3code-web",
    serviceVersion: import.meta.env.APP_VERSION,
    runtime: "browser",
    serviceInstanceId: ClientTracer.serviceInstanceId,
    client: typeof window !== "undefined" && window.desktopBridge ? "desktop" : "web",
  },
  { isEnabled: () => relayTelemetryEnabled() === true },
).pipe(Layer.provide(layerHttpClient));

type RuntimeLayerSource =
  | typeof layerHttpClient
  | typeof layerWebCrypto
  | typeof layerWebSocketConstructor
  | typeof layerRelayTracing
  | typeof ClientTracer.layer
  | typeof layerRetiredManagedRelay;

const primaryHttpRuntime = ManagedRuntime.make(
  PrimaryEnvironmentHttpClient.layer.pipe(Layer.provide(PrimaryEnvironmentHttpLayer.layer)),
);

export type PrimaryHttpEffectRunner = <A, E>(
  effect: Effect.Effect<A, E, PrimaryEnvironmentHttpClient.PrimaryEnvironmentHttpClient>,
) => Promise<A>;

const livePrimaryHttpRunner: PrimaryHttpEffectRunner = (effect) =>
  primaryHttpRuntime.runPromise(effect);

let primaryHttpRunner = livePrimaryHttpRunner;

export const runPrimaryHttp = <A, E>(
  effect: Effect.Effect<A, E, PrimaryEnvironmentHttpClient.PrimaryEnvironmentHttpClient>,
) => primaryHttpRunner(effect);

export function __setPrimaryHttpRunnerForTests(runner?: PrimaryHttpEffectRunner): void {
  primaryHttpRunner = runner ?? livePrimaryHttpRunner;
}

const layerRuntime = Layer.mergeAll(
  layerHttpClient,
  layerWebCrypto,
  layerWebSocketConstructor,
  ClientTracer.layer,
  layerRelayTracing,
  layerRetiredManagedRelay.pipe(Layer.provide(Layer.mergeAll(layerHttpClient, layerWebCrypto))),
);

export const runtime: ManagedRuntime.ManagedRuntime<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = ManagedRuntime.make(layerRuntime);

export const layer: Layer.Layer<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = Layer.effectContext(runtime.contextEffect);
