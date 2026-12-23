import { Flag } from "effect/cli";

import { RelayListenPort } from "../relay/relayListenPort.ts";

export const relayServerFlags = {
  relayEnabled: Flag.Boolean("relay").pipe(
    Flag.withDescription(
      "Enable the self-hosted relay with loopback management (equivalent to XCODEAPP_RELAY_ENABLED).",
    ),
    Flag.optional,
  ),
  relayPort: Flag.Int("relay-port").pipe(
    Flag.withSchema(RelayListenPort),
    Flag.withDescription("Self-hosted relay port, or 0 for an OS-selected port."),
    Flag.optional,
  ),
} as const;
