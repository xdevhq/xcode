import { assert, it } from "@effect/vitest";

import { allowedFor } from "./relayTracingPolicy.ts";

it("reports the server's relay tracing policy to clients", () => {
  assert.isTrue(allowedFor({}, undefined));
  assert.isFalse(allowedFor({ XCODEAPP_TELEMETRY_ENABLED: "false" }, undefined));
  assert.isFalse(allowedFor({ CI: "true" }, undefined));
  assert.isTrue(allowedFor({ CI: "true", XCODEAPP_TELEMETRY_ENABLED: "true" }, undefined));
  assert.isFalse(allowedFor({ XCODEAPP_DESKTOP_SHELL_DISCOVERY_PENDING: "1" }, undefined));
  assert.isFalse(
    allowedFor(
      { XCODEAPP_TELEMETRY_ENABLED: "true" },
      { organization: "Example Corp", lockedSettings: [], limits: { telemetry: false } },
    ),
  );
});
