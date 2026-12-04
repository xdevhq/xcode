import { createSelfHostedRelayAdminAtoms } from "@xcode/client-runtime/state/self-hosted-relay-admin";

import { connectionAtomRuntime } from "../connection/runtime";

export const relayAdmin = createSelfHostedRelayAdminAtoms(connectionAtomRuntime);
