import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  HarnessDriverKind,
  HarnessInstanceId,
  ThreadId,
} from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as HarnessRegistry from "../../../harness/HarnessRegistry.ts";
import * as Settings from "../../../serverSettings.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as UsageHandlers from "./handlers.ts";
import { UsageLimitsToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:usage");
const codex = HarnessInstanceId.make("codex");

const scopes = {
  thread: {
    thread: {
      threadId: ThreadId.make("thread:usage"),
      harnessSessionId: "provider:usage",
      harnessInstanceId: codex,
    },
    client: undefined,
  },
  linked: {
    thread: undefined,
    client: {
      sessionId: "peer",
      label: "X Code · peer",
      access: "approval-required",
      linked: true,
    },
  },
  outside: {
    thread: undefined,
    client: { sessionId: "outside", label: "Claude Code", access: "read-only" },
  },
} as const;

const read = (scope: (typeof scopes)[keyof typeof scopes]) =>
  Effect.gen(function* () {
    const toolkit = yield* UsageLimitsToolkit;
    return yield* toolkit.handle("xcode_usage_limits_read", {}).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(UsageHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId,
              requestNamespace: "provider:usage",
              capabilities: new Set(["orchestration" as const]),
              issuedAt: 0,
              ...scope,
            }),
            Layer.mock(HarnessRegistry.HarnessRegistry)({
              getHarnesses: Effect.succeed([
                {
                  instanceId: codex,
                  driver: HarnessDriverKind.make("codex"),
                  enabled: true,
                  installed: true,
                  version: null,
                  status: "ready",
                  auth: { status: "authenticated", email: "riley@example.com" },
                  checkedAt: "2026-09-03T11:00:00.000Z",
                  models: [],
                  slashCommands: [],
                  skills: [],
                  usageLimits: {
                    checkedAt: "2026-09-03T11:00:00.000Z",
                    windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 25 }],
                  },
                },
              ]),
            }),
            Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
            Layer.mock(Settings.ServerSettingsService)({
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                usageLimitMappings: { pi: "claudeAgent" },
              }),
            }),
          ),
        ),
      ),
    ),
  );

it.effect("answers threads and linked environments", () =>
  Effect.gen(function* () {
    for (const scope of [scopes.thread, scopes.linked]) {
      const result = yield* read(scope);
      expect(result).toMatchObject({
        harnesses: [{ harnessInstanceId: "codex", status: "ok", windows: [{ leftPercent: 75 }] }],
        sources: [],
      });
      expect(JSON.stringify(result)).not.toContain("riley@example.com");
    }
  }),
);

it.effect("refuses outside MCP clients", () =>
  Effect.gen(function* () {
    expect(yield* read(scopes.outside)).toMatchObject({ code: "capability_denied" });
  }),
);
