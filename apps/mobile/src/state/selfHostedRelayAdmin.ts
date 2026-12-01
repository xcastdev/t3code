import { createSelfHostedRelayAdminAtoms } from "@t3tools/client-runtime/state/self-hosted-relay-admin";

import { connectionAtomRuntime } from "../connection/runtime";

export const relayAdmin = createSelfHostedRelayAdminAtoms(connectionAtomRuntime);
