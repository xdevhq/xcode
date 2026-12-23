import {
  NodeId,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessThreadId,
  HarnessTurnId,
  RunId,
  type OrchestrationV2HarnessTurn,
  type ServerHarness,
  type TurnTokenUsage,
} from "@xcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as HarnessRegistry from "../harness/HarnessRegistry.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import { projectEvent } from "./eventProjection.ts";
import { modelLabel } from "./HarnessDimensions.ts";
import {
  HarnessTurnAnalytics,
  layer,
  harnessTurnProperties,
  type HarnessTurnAnalyticsContext,
  type HarnessTurnSegment,
} from "./HarnessUsageAnalytics.ts";

const makeServerHarness = (driver: string, models: ReadonlyArray<string>): ServerHarness => ({
  instanceId: HarnessInstanceId.make(driver),
  driver: HarnessDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-06-01T12:00:00.000Z",
  models: models.map((slug) => ({
    slug,
    name: slug,
    provider: "OpenAI",
    isCustom: false,
    capabilities: null,
  })),
  slashCommands: [],
  skills: [],
});

const harnesses: ReadonlyArray<ServerHarness> = [
  makeServerHarness("codex", ["gpt-6-sol"]),
  makeServerHarness("claudeAgent", ["claude-opus-5-5"]),
];
const label = (driver: string, model: string) => modelLabel(harnesses, driver, model);

const at = (ms: number) => DateTime.makeUnsafe(ms);
const complete = (
  input: number,
  output: number,
  extra: Partial<Extract<TurnTokenUsage, { readonly usageStatus: "complete" }>> = {},
): TurnTokenUsage => ({
  usageStatus: "complete",
  usageScope: "main_agent",
  hasSubagents: false,
  inputTokens: input,
  outputTokens: output,
  ...extra,
});

const turn = (id: string, usage: TurnTokenUsage): OrchestrationV2HarnessTurn => ({
  id: HarnessTurnId.make(id),
  harnessThreadId: HarnessThreadId.make("harness-thread"),
  nodeId: NodeId.make(`node:${id}`),
  runAttemptId: null,
  nativeTurnRef: null,
  ordinal: 1,
  status: "completed",
  startedAt: at(1_000),
  completedAt: at(4_000),
  turnTokenUsage: usage,
});

const context = (runId: string, segment: HarnessTurnSegment): HarnessTurnAnalyticsContext => ({
  runId: RunId.make(runId),
  modelSelection: {
    instanceId: HarnessInstanceId.make("codex"),
    model: "gpt-6-sol",
    options: [
      { id: "reasoningEffort", value: "xhigh" },
      { id: "serviceTier", value: "priority" },
    ],
  },
  runtimeMode: "full-access",
  interactionMode: "default",
  origin: { createdBy: "user", creationSource: "web", scheduled: false, subagent: false },
  segment,
});

const settled = (runId: string) => ({
  runId: RunId.make(runId),
  status: "completed" as const,
  completedAt: at(9_000),
  childrenRunning: false,
});

describe("provider usage reporting", () => {
  it.effect(
    "records one request across a continuation, a child, a replay, and a late child",
    () => {
      const recorded: Array<readonly [string, Readonly<Record<string, unknown>> | undefined]> = [];
      const layerTest = layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(
              AnalyticsService.AnalyticsService,
              makeTestAnalytics((event, properties) =>
                Effect.sync(() => {
                  recorded.push([event, properties]);
                  return true;
                }),
              ),
            ),
            Layer.effect(
              HarnessRegistry.HarnessRegistry,
              Effect.map(HarnessRegistry.HarnessRegistry, (base) =>
                HarnessRegistry.HarnessRegistry.of({
                  ...base,
                  getHarnesses: Effect.succeed(harnesses),
                }),
              ),
            ).pipe(Layer.provide(HarnessRegistry.layerEmpty)),
          ),
        ),
      );
      return Effect.gen(function* () {
        const analytics = yield* HarnessTurnAnalytics;
        const root = context("run-a", "initial");
        yield* analytics.runStarted({ runId: RunId.make("run-a"), driver: "codex", context: root });
        const first = { driver: "codex", context: root };
        const firstTurn = turn("root", complete(100, 10, { models: ["gpt-6-sol"] }));
        yield* analytics.turnCompleted({ ...first, harnessTurn: firstTurn });
        yield* analytics.turnCompleted({ ...first, harnessTurn: firstTurn });
        yield* analytics.turnCompleted({
          driver: "codex",
          context: context("run-a", "continuation"),
          harnessTurn: turn("goal", complete(50, 5, { models: ["gpt-6-sol"] })),
        });
        yield* analytics.turnCompleted({
          driver: "codex",
          context: context("run-a", "native_child"),
          harnessTurn: turn("child", complete(20, 2)),
        });
        yield* analytics.runSettled(settled("run-a"));
        yield* analytics.turnCompleted({
          driver: "codex",
          context: context("run-a", "native_child"),
          harnessTurn: turn("late-child", complete(7, 1)),
        });
        yield* analytics.runSettled(settled("run-a"));
        yield* analytics.runStarted({
          runId: RunId.make("run-b"),
          driver: "codex",
          context: context("run-b", "initial"),
        });
        yield* analytics.runSettled(settled("run-b"));

        const requests = recorded.filter(([event]) => event === "provider.request.completed");
        expect(recorded.filter(([event]) => event === "harness.turn.completed")).toHaveLength(5);
        expect(requests).toHaveLength(2);
        const sentAt = (tier: "minimal" | "full") =>
          projectEvent(tier, "provider.request.completed", requests[0]?.[1])?.properties;
        // Raw model names leave at Full only.
        expect(sentAt("full")).toMatchObject({ rawModel: "gpt-6-sol" });
        // The whole Minimal payload: no run, turn, or thread ids, prompts, or raw model names.
        expect(sentAt("minimal")).toEqual({
          reportVersion: 2,
          harness: "codex",
          requestKind: "user",
          terminalStatus: "completed",
          lifecycleObserved: true,
          model: "gpt-6-sol",
          effort: "xhigh",
          serviceTier: "fast",
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "web",
          scheduled: false,
          subagent: false,
          harnessTurns: 2,
          continuations: 1,
          steeringRestarts: 0,
          usageStatus: "complete",
          inputTokens: 150,
          outputTokens: 15,
          nativeChildTurns: 1,
          childUsageStatus: "complete",
          childInputTokens: 20,
          childOutputTokens: 2,
          durationMs: 8_000,
        });
        expect(requests[1]?.[1]).toMatchObject({ harnessTurns: 0, usageStatus: "unavailable" });
      }).pipe(Effect.provide(layerTest));
    },
  );

  it("reports catalog models by slug, custom models by driver, and closed efforts only", () => {
    const routed = (model: string, variant: string) =>
      harnessTurnProperties(
        {
          driver: "opencode",
          context: {
            modelSelection: {
              instanceId: HarnessInstanceId.make("opencode"),
              model,
              options: [{ id: "variant", value: variant }],
            },
          },
          harnessTurn: turn("t", complete(1, 1, { models: [model] })),
        },
        label,
      );
    expect(routed("my-proxy/claude-opus-5-5", "high")).toMatchObject({
      model: "claude-opus-5-5",
      observedModel: "claude-opus-5-5",
      effort: "high",
    });
    const local = routed("ollama/acme-internal", "secret-variant");
    expect(local).toMatchObject({
      model: "custom:opencode",
      observedModel: "custom:opencode",
    });
    expect(local).not.toHaveProperty("effort");
  });
});
