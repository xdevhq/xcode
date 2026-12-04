import { createSelfHostedRelayAccountAtoms } from "@xcode/client-runtime/state/self-hosted-relay-account";

import { connectionAtomRuntime } from "../connection/runtime";

export const selfHostedRelayAccount = createSelfHostedRelayAccountAtoms(connectionAtomRuntime);
