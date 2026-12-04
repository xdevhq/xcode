import { OrchestratorMcpEnvironmentTarget, OrchestratorMcpFailure } from "@xcode/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as HarnessRegistry from "../../../harness/HarnessRegistry.ts";
import * as Settings from "../../../serverSettings.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import { UsageLimitsDigest } from "../../../usage/usageLimitsDigest.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const UsageLimitsReadTool = Tool.make("xcode_usage_limits_read", {
  description:
    "Read how much usage is left: each harness instance's plan windows and each usage source's accounts, balances and spend caps. Readings are cached; compare `checkedAt` with `now`. `status: none` means no limits reported, not unlimited. `sameAccountAs` marks a login already listed.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: UsageLimitsDigest,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    HarnessRegistry.HarnessRegistry,
    UsageLimitSources.UsageLimitSources,
    Settings.ServerSettingsService,
  ],
})
  .annotate(Tool.Title, "Read remaining usage")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.threadsAndLinkedCallers);

export const UsageLimitsToolkit = Toolkit.make(UsageLimitsReadTool);
