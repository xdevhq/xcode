import { OrchestratorMcpFailure } from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HarnessRegistry from "../../../harness/HarnessRegistry.ts";
import * as Settings from "../../../serverSettings.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import { usageLimitsDigest } from "../../../usage/usageLimitsDigest.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { UsageLimitsToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(UsageLimitsToolkit, {
  xcode_usage_limits_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      // Outside MCP clients cannot read usage anywhere else; a linked environment forwards a thread's call.
      if (scope.thread === undefined && scope.client !== undefined && !scope.client.linked) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only agents in X Code threads can read usage limits.",
        });
      }
      const registry = yield* HarnessRegistry.HarnessRegistry;
      const sources = yield* UsageLimitSources.UsageLimitSources;
      const settings = yield* Settings.ServerSettingsService;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      return usageLimitsDigest({
        harnesses: yield* registry.getHarnesses,
        sources: yield* sources.current,
        userLabels: current.usageLimitSources,
        mappings: current.usageLimitMappings,
        now: yield* DateTime.now,
      });
    }),
  ),
});
