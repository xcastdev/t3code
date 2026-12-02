import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const RETIRED = "T3 Connect is retired.";

// client-runtime still requires these hosted T3 Connect services. Hosted routes are never
// dialed (HostedConnectAvailable is false), so a disabled client and a refusing signer suffice.
export const layer = ManagedRelay.layer({ relayUrl: "", clientId: RelayMobileClientId }).pipe(
  Layer.provideMerge(
    Layer.succeed(
      ManagedRelay.ManagedRelayDpopSigner,
      ManagedRelay.ManagedRelayDpopSigner.of({
        thumbprint: Effect.fail(
          new ManagedRelay.ManagedRelayDpopKeyLoadError({
            keyStore: "expo-secure-store",
            cause: RETIRED,
          }),
        ),
        createProof: Effect.fn("RetiredHostedRelay.createProof")(function* (input) {
          return yield* new ManagedRelay.ManagedRelayDpopProofCreationError({
            method: input.method,
            url: input.url,
            cause: RETIRED,
          });
        }),
      }),
    ),
  ),
);
