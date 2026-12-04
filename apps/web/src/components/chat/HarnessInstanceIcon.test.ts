import { HarnessDriverKind } from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveHarnessInstanceAcpRegistryIconUrl } from "./HarnessInstanceIcon";

describe("resolveHarnessInstanceAcpRegistryIconUrl", () => {
  it("uses allowlisted catalog metadata and rejects untrusted overrides", () => {
    expect(
      resolveHarnessInstanceAcpRegistryIconUrl({
        driverKind: HarnessDriverKind.make("acpRegistry"),
        agentId: "kilo",
        iconUrl: "https://cdn.agentclientprotocol.com/registry/icons/kilo.svg",
      }),
    ).toBe("https://cdn.agentclientprotocol.com/registry/icons/kilo.svg");
    expect(
      resolveHarnessInstanceAcpRegistryIconUrl({
        driverKind: HarnessDriverKind.make("acpRegistry"),
        agentId: "generic-agent",
        iconUrl: "https://example.com/not-official.svg",
      }),
    ).toBe("https://cdn.agentclientprotocol.com/registry/v1/latest/generic-agent.svg");
  });
});
