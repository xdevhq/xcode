import { WS_METHODS } from "@xcode/contracts";
import type { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

export function createImessageEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    updateSettings: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:imessage:update-settings",
      tag: WS_METHODS.serverUpdateSettings,
    }),
    searchImessageChats: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:imessage:search",
      tag: WS_METHODS.serverSearchImessageChats,
    }),
    testImessageChannel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:imessage:test",
      tag: WS_METHODS.serverTestImessageChannel,
    }),
    imessageWebhookUrl: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:imessage:webhook-url",
      tag: WS_METHODS.serverImessageWebhookUrl,
    }),
  };
}
