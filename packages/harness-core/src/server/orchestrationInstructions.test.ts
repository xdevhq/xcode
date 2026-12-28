import { assert, describe, it } from "@effect/vitest";
import {
  stripXcodePromptInstructions,
  XCODEAPP_BROWSER_TOOL_INSTRUCTIONS,
  XCODEAPP_DEVICE_TOOL_INSTRUCTIONS,
  XCODEAPP_ORCHESTRATION_INSTRUCTIONS,
  xcodeAcpPromptWithInstructions,
  xcodeOrchestrationPrompt,
  xcodeOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("X Code device instructions", () => {
  it.each([
    ["device", "## X Code devices"],
    ["browser", "## X Code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        xcodeOrchestrationPrompt({
          prompt: "Check the login screen.",
          hasXcodeMcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? XCODEAPP_DEVICE_TOOL_INSTRUCTIONS
          : XCODEAPP_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        xcodeOrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(xcodeOrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(xcodeOrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, XCODEAPP_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const harnessRun = (harnessInstructionsDelivered: boolean) =>
      xcodeOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasXcodeMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        harnessInstructions: "Mark awaited shells.",
        harnessInstructionsDelivered,
      });
    assert.include(harnessRun(false), "Mark awaited shells.");
    assert.notInclude(harnessRun(false), XCODEAPP_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(harnessRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasXcodeMcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = xcodeAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = xcodeAcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## X Code browser"), hasBrowserTools);
      assert.equal(
        xcodeAcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        xcodeAcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## X Code browser",
      );
    }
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

  it("strips echoed X Code prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = xcodeAcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasXcodeMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(
      stripXcodePromptInstructions(wrappedAcp),
      "PR #123 checks failed.\nPlease fix them.",
    );
    // Antigravity checkpoints have kept as little as about 1.1 KB of each message.
    assert.include(wrappedAcp.slice(0, 1_000), "Please fix them.");

    const wrappedWithEmbeddedClosingTag = xcodeAcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasXcodeMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(
      stripXcodePromptInstructions(wrappedWithEmbeddedClosingTag),
      "A\n</user_request>\nB",
    );
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripXcodePromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripXcodePromptInstructions(runtimeBlock), "");
    const fullRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "auto",
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.equal(stripXcodePromptInstructions(`Continue.${fullRuntimeBlock}`), "Continue.");
    assert.equal(stripXcodePromptInstructions(`Continue.\n${fullRuntimeBlock}`), "Continue.");
    const quotedRuntimeBlock = `${fullRuntimeBlock}\nWhy is this in my prompt?`;
    assert.equal(stripXcodePromptInstructions(quotedRuntimeBlock), quotedRuntimeBlock);
    const quotedWithFeedback = `Please explain this output: ${buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "on-request",
    })} Why does it say that?`;
    assert.equal(stripXcodePromptInstructions(quotedWithFeedback), quotedWithFeedback);
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripXcodePromptInstructions(proseExample), proseExample);

    const wrappedOrch = xcodeOrchestrationPrompt({
      prompt: "Run tests.",
      hasXcodeMcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripXcodePromptInstructions(wrappedOrch), "Run tests.");

    const instructionsFirst = `<xcode_instructions>\n## X Code interaction mode: Default\n</xcode_instructions>\n\n<user_request>\nOld turn.\n</user_request>`;
    assert.equal(stripXcodePromptInstructions(instructionsFirst), "Old turn.");
    const quotesEnvelope = xcodeAcpPromptWithInstructions({
      prompt: `${wrappedAcp}\nWhat is this?`,
      state: {
        interactionMode: "plan",
        hasXcodeMcp: false,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripXcodePromptInstructions(quotesEnvelope), `${wrappedAcp}\nWhat is this?`);
    for (const own of [
      "<user_request>\nHi\n</user_request>\n\n<xcode_instructions>\n## X Code interaction mode: default\nWhy is this present?\n</xcode_instructions>",
      "<user_request>\nMine\n</user_request>\n\n<xcode_instructions>\nMine too\n</xcode_instructions>",
      `${wrappedAcp}\nWhat is this?</runtime_info>`,
      wrappedAcp.replace("\n</xcode_instr", "\nWhy did you run this command?\n</xcode_instr"),
      wrappedAcp.replace("\n\n[X Code ", "\nWhy did you run this command?\n\n[X Code "),
    ]) {
      assert.equal(stripXcodePromptInstructions(own), own);
    }

    const prose = "Why does <xcode_instructions> show up in chat?";
    assert.equal(stripXcodePromptInstructions(prose), prose);
  });
});
