import { SelfHostedRelayRevokeDeviceInput } from "@t3tools/contracts/selfHostedRelay";
import {
  SelfHostedRelayPushStatus,
  SelfHostedRelayRegisterLiveActivityInput,
  SelfHostedRelayRegisterLiveActivityResult,
} from "@t3tools/contracts/selfHostedRelayPush";
import { RelayPush } from "@t3tools/relay-core/RelayPush";
import { RelayRuntime } from "@t3tools/relay-core/RelayRuntime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { authenticatedRoute, json, readJson, readPath } from "./SelfHostedRelayHttp.ts";

const invalid = "invalid_request" as const;

export const layer = Layer.mergeAll(
  authenticatedRoute("POST", "/devices/:deviceId/live-activities", (credential) =>
    Effect.gen(function* () {
      const { deviceId } = yield* readPath(SelfHostedRelayRevokeDeviceInput);
      const input = yield* readJson(SelfHostedRelayRegisterLiveActivityInput);
      if (input.deviceId !== deviceId) return yield* Effect.fail(invalid);
      const relay = yield* RelayRuntime;
      const result = yield* relay.registerLiveActivity(credential, input);
      return yield* json(SelfHostedRelayRegisterLiveActivityResult)(result);
    }),
  ),
  authenticatedRoute("GET", "/push/status", (credential) =>
    Effect.gen(function* () {
      const push = yield* Effect.serviceOption(RelayPush);
      if (Option.isSome(push)) {
        return yield* json(SelfHostedRelayPushStatus)(yield* push.value.status(credential));
      }
      // Without a push manifest, tokens are stored but nothing starts a Live Activity.
      const relay = yield* RelayRuntime;
      yield* relay.authorize(credential, [{ kind: "status.read" }]);
      return yield* json(SelfHostedRelayPushStatus)({
        version: 1,
        apns: { configured: false },
        fcm: { configured: false },
        activeGenerations: 0,
      });
    }),
  ),
);
