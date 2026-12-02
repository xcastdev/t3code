import { EnvironmentHttpApi, EnvironmentHttpBadRequestError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

export const CONNECT_UNAVAILABLE_MESSAGE = "T3 Connect is no longer available.";

const unavailable = () =>
  Effect.fail(new EnvironmentHttpBadRequestError({ message: CONNECT_UNAVAILABLE_MESSAGE }));

/** Old clients and the hosted relay may still call these routes; every one is refused. */
export const layer = HttpApiBuilder.group(EnvironmentHttpApi, "connect", (handlers) =>
  handlers
    .handle("linkProof", unavailable)
    .handle("relayConfig", unavailable)
    .handle("linkState", unavailable)
    .handle("checkReachability", unavailable)
    .handle("unlink", unavailable)
    .handle("preferences", unavailable)
    .handle("health", unavailable)
    .handle("t3MintCredential", unavailable),
);
