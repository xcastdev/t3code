import { createSelfHostedRelayAccountAtoms } from "@t3tools/client-runtime/state/self-hosted-relay-account";

import { connectionAtomRuntime } from "../connection/runtime";

export const selfHostedRelayAccount = createSelfHostedRelayAccountAtoms(connectionAtomRuntime);
