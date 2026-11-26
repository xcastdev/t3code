import { ExternalNotificationTestResult } from "@t3tools/contracts";
import {
  SelfHostedRelayDiagnostics,
  SelfHostedRelayDiagnosticsQuery,
  SelfHostedRelayExternalDestination,
  SelfHostedRelayExternalDestinationList,
  SelfHostedRelayExternalDestinationTarget,
  SelfHostedRelayPutExternalDestinationInput,
  SelfHostedRelayTestExternalDestinationInput,
} from "@t3tools/contracts/selfHostedRelayNotifications";
import { RelayDiagnostics } from "@t3tools/relay-core/RelayDiagnostics";
import {
  RelayNotifications,
  RelayNotificationTransport,
} from "@t3tools/relay-core/RelayNotifications";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";

import * as ExternalNotificationTransport from "../notifications/ExternalNotificationTransport.ts";
import { authenticatedRoute, json, readJson, readPath } from "./SelfHostedRelayHttp.ts";

const invalid = "invalid_request" as const;
const destinationPath = "/notifications/destinations/:destinationId";
const noContent = HttpServerResponse.empty({
  status: 204,
  headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
});

const diagnosticsQuery = HttpRouter.schemaParams(SelfHostedRelayDiagnosticsQuery, {
  onExcessProperty: "error",
}).pipe(Effect.mapError(() => invalid));

/** Relay sends use the environment's webhook egress policy, private origins included. */
export const transportLayer = Layer.effect(
  RelayNotificationTransport,
  Effect.map(ExternalNotificationTransport.ExternalNotificationTransport, ({ send }) =>
    RelayNotificationTransport.of({ send }),
  ),
).pipe(Layer.provide(ExternalNotificationTransport.layer));

export const layer = Layer.mergeAll(
  authenticatedRoute("GET", "/notifications/destinations", (credential) =>
    RelayNotifications.use((notifications) => notifications.listDestinations(credential)).pipe(
      Effect.flatMap(json(SelfHostedRelayExternalDestinationList)),
    ),
  ),
  authenticatedRoute("PUT", destinationPath, (credential) =>
    Effect.gen(function* () {
      const { destinationId } = yield* readPath(SelfHostedRelayExternalDestinationTarget);
      const { destination } = yield* readJson(SelfHostedRelayPutExternalDestinationInput);
      if (destination.id !== destinationId) return yield* Effect.fail(invalid);
      const notifications = yield* RelayNotifications;
      const saved = yield* notifications.putDestination(credential, destination);
      return yield* json(SelfHostedRelayExternalDestination)(saved);
    }),
  ),
  authenticatedRoute("DELETE", destinationPath, (credential) =>
    Effect.gen(function* () {
      const { destinationId } = yield* readPath(SelfHostedRelayExternalDestinationTarget);
      const notifications = yield* RelayNotifications;
      yield* notifications.deleteDestination(credential, destinationId);
      return noContent;
    }),
  ),
  authenticatedRoute("POST", `${destinationPath}/test`, (credential) =>
    Effect.gen(function* () {
      const { destinationId } = yield* readPath(SelfHostedRelayExternalDestinationTarget);
      const { environmentId } = yield* readJson(SelfHostedRelayTestExternalDestinationInput);
      const notifications = yield* RelayNotifications;
      const result = yield* notifications.testDestination(credential, destinationId, environmentId);
      return yield* json(ExternalNotificationTestResult)(result);
    }),
  ),
  authenticatedRoute("GET", "/diagnostics", (credential) =>
    Effect.gen(function* () {
      const query = yield* diagnosticsQuery;
      const diagnostics = yield* RelayDiagnostics;
      return yield* json(SelfHostedRelayDiagnostics)(yield* diagnostics.list(credential, query));
    }),
  ),
);
