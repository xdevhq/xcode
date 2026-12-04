import { assert, describe, it } from "@effect/vitest";

import {
  XCODEAPP_DEVICE_TOOL_INSTRUCTIONS,
  XCODEAPP_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  XCODEAPP_ORCHESTRATION_INSTRUCTIONS,
  xcodeAcpPromptWithInstructions,
  xcodeOrchestrationPrompt,
  xcodeOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("X Code device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of [
      "`device_list`",
      "`device_open`",
      "`agent-device`",
      "ssh",
      "`hostId`",
      "`deviceId`",
    ]) {
      assert.include(XCODEAPP_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    // device_open rejects `id`, which is only device_list's field for the device.
    assert.notInclude(XCODEAPP_DEVICE_TOOL_INSTRUCTIONS, "`id`");
    assert.notInclude(XCODEAPP_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__xcode__device_list,mcp__xcode__device_open,mcp__xcode__device_screenshot,mcp__xcode__device_close`.";
    assert.include(XCODEAPP_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      XCODEAPP_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      XCODEAPP_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      XCODEAPP_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      XCODEAPP_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails,",
    );
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(xcodeOrchestrationSystemPrompt(true, true), XCODEAPP_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(xcodeOrchestrationSystemPrompt(true, false), "## X Code devices");
    assert.isUndefined(xcodeOrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      xcodeOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasXcodeMcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), XCODEAPP_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## X Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      xcodeOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasXcodeMcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), XCODEAPP_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), XCODEAPP_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      xcodeOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasXcodeMcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), XCODEAPP_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasXcodeMcp: true, hasDeviceTools: false } as const;
    const withDevices = xcodeAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, XCODEAPP_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      xcodeAcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(
      xcodeAcpPromptWithInstructions({ prompt: "Hi.", state }),
      "## X Code devices",
    );
    const withProxy = xcodeAcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(xcodeAcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});
