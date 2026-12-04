import {
  NodeId,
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
import { modelLabel } from "./HarnessDimensions.ts";
import {
  HarnessTurnAnalytics,
  RequestUsageLedger,
  layer,
  harnessTurnProperties,
  type HarnessTurnAnalyticsContext,
  type HarnessTurnSegment,
} from "./HarnessUsageAnalytics.ts";

const harnesses = [
  { driver: "codex", models: [{ slug: "gpt-6-sol" }] },
  { driver: "pi", models: [{ slug: "/Users/jane/models/llama.gguf", aliases: ["pi-local"] }] },
  { driver: "claudeAgent", models: [{ slug: "claude-opus-5-5" }, { slug: "claude-haiku-4-5" }] },
  // Antigravity ships models before the bundled manifest lists them.
  {
    driver: "antigravity",
    models: [
      { slug: "gemini-4-neon", aliases: ["antigravity-default"] },
      { slug: "gemini-4-hydrogen" },
    ],
  },
].map(
  ({ driver, models }) =>
    ({
      instanceId: HarnessInstanceId.make(driver),
      driver,
      auth: { status: "authenticated" },
      models: models.map((model) => ({ ...model, isCustom: false })),
    }) as unknown as ServerHarness,
);
const label = (driver: string, model: string) => modelLabel(harnesses, driver, model);

const at = (ms: number) => DateTime.makeUnsafe(ms);
const complete = (input: number, output: number, extra: Partial<TurnTokenUsage> = {}) =>
  ({
    usageStatus: "complete",
    usageScope: "main_agent",
    hasSubagents: false,
    inputTokens: input,
    outputTokens: output,
    ...extra,
  }) as TurnTokenUsage;

const turn = (
  id: string,
  usage: TurnTokenUsage | undefined,
  status: OrchestrationV2HarnessTurn["status"] = "completed",
): OrchestrationV2HarnessTurn => ({
  id: HarnessTurnId.make(id),
  harnessThreadId: HarnessThreadId.make("harness-thread"),
  nodeId: NodeId.make(`node:${id}`),
  runAttemptId: null,
  nativeTurnRef: null,
  ordinal: 1,
  status,
  startedAt: at(1_000),
  completedAt: at(4_000),
  ...(usage === undefined ? {} : { turnTokenUsage: usage }),
});

const context = (
  runId: string,
  segment: HarnessTurnSegment,
  model = "gpt-6-sol",
): HarnessTurnAnalyticsContext => ({
  runId: RunId.make(runId),
  modelSelection: {
    instanceId: HarnessInstanceId.make("codex"),
    model,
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

const settled = (runId: string, childrenRunning = false) => ({
  runId: RunId.make(runId),
  status: "completed" as const,
  completedAt: at(9_000),
  childrenRunning,
});

describe("provider usage reporting", () => {
  it.effect(
    "records one request across a continuation, a child, a replay, and a late child",
    () => {
      const recorded: Array<readonly [string, unknown]> = [];
      const layerTest = layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(AnalyticsService.AnalyticsService)({
              record: (event, properties) =>
                Effect.sync(() => {
                  recorded.push([event, properties]);
                  return true;
                }),
            }),
            Layer.mock(HarnessRegistry.HarnessRegistry)({
              getHarnesses: Effect.succeed(harnesses),
            }),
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
        expect(recorded.filter(([event]) => event === "provider.turn.completed")).toHaveLength(5);
        expect(requests).toHaveLength(2);
        // The whole payload: no run, turn, or thread ids, prompts, or raw model names.
        expect(requests[0]?.[1]).toEqual({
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

  it("keeps a request partial when its start, a steered segment, or a counter is missing", () => {
    const ledger = new RequestUsageLedger();
    ledger.start(RunId.make("restarted"), "codex", {
      ...context("restarted", "initial"),
      restartContinuation: true,
    });
    ledger.add({
      driver: "codex",
      context: context("restarted", "initial"),
      harnessTurn: turn("after-restart", complete(10, 1)),
    });
    expect(ledger.settle(settled("restarted"), label)).toMatchObject({
      restartContinuation: true,
      lifecycleObserved: false,
      usageStatus: "partial",
      inputTokens: 10,
    });

    ledger.start(RunId.make("steered"), "claudeAgent", context("steered", "initial"));
    ledger.add({
      driver: "claudeAgent",
      context: context("steered", "initial"),
      harnessTurn: turn(
        "steered-away",
        { usageStatus: "partial", usageScope: "main_agent", hasSubagents: false, outputTokens: 4 },
        "interrupted",
      ),
    });
    ledger.add({
      driver: "claudeAgent",
      context: context("steered", "steering_restart"),
      harnessTurn: turn("steered-to", complete(30, 6)),
    });
    expect(ledger.settle(settled("steered"), label)).toMatchObject({
      usageStatus: "partial",
      steeringRestarts: 1,
      inputTokens: 30,
      outputTokens: 10,
    });

    ledger.start(RunId.make("silent"), "grok", context("silent", "initial"));
    ledger.add({
      driver: "grok",
      context: context("silent", "initial"),
      harnessTurn: turn("silent", undefined),
    });
    const silent = ledger.settle(settled("silent", true), label);
    expect(silent).toMatchObject({
      usageStatus: "unavailable",
      childrenRunning: true,
      childUsageStatus: "unavailable",
    });
    expect(silent).not.toHaveProperty("outputTokens");
  });

  it("confirms only the models a provider reported", () => {
    const opus = context("models", "initial", "claude-opus-5-5");
    const properties = (usage: TurnTokenUsage | undefined) =>
      harnessTurnProperties(
        { driver: "claudeAgent", context: opus, harnessTurn: turn("t", usage) },
        label,
      );
    expect(properties(complete(1, 1, { models: ["claude-haiku-4-5-20251001"] }))).toMatchObject({
      model: "claude-opus-5-5",
      observedModel: "claude-haiku-4-5",
      mixedModels: false,
    });
    const unconfirmed = properties(complete(1, 1));
    expect(unconfirmed).toMatchObject({ model: "claude-opus-5-5" });
    expect(unconfirmed).not.toHaveProperty("mixedModels");
    expect(properties(complete(1, 1, { models: ["a", "b"] }))).toMatchObject({ mixedModels: true });

    const ledger = new RequestUsageLedger();
    ledger.start(RunId.make("mixed"), "codex", context("mixed", "initial"));
    ledger.add({
      driver: "codex",
      context: context("mixed", "initial"),
      harnessTurn: turn("root", complete(1, 1, { models: ["gpt-6-sol"] })),
    });
    ledger.add({
      driver: "codex",
      context: context("mixed", "native_child"),
      harnessTurn: turn("child", complete(1, 1, { models: ["gpt-6-luna"] })),
    });
    expect(ledger.settle(settled("mixed"), label)).toMatchObject({ mixedModels: true });
  });

  it("keeps zero, absent, local-command, and ledger usage distinct", () => {
    const properties = (usage: TurnTokenUsage | undefined) =>
      harnessTurnProperties(
        { driver: "claudeAgent", context: context("z", "initial"), harnessTurn: turn("t", usage) },
        label,
      );
    expect(properties(complete(0, 0))).toMatchObject({
      usageStatus: "complete",
      usageReported: true,
      inputTokens: 0,
      outputTokens: 0,
    });
    const absent = properties(undefined);
    expect(absent).toMatchObject({ usageStatus: "unavailable", usageReported: false });
    expect(absent).not.toHaveProperty("outputTokens");
    expect(
      properties(
        complete(0, 0, { localCommand: true, otherUsage: { inputTokens: 900, outputTokens: 80 } }),
      ),
    ).toMatchObject({ localCommand: true, otherInputTokens: 900, otherOutputTokens: 80 });
    expect(properties(complete(74_167, 236, { reasoningTokens: 30 }))).toMatchObject({
      outputTokens: 236,
      reasoningTokens: 30,
    });
  });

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

  it("maps vendor catalog aliases to their slug and user-configured models to their driver", () => {
    expect(label("antigravity", "gemini-4-hydrogen")).toBe("gemini-4-hydrogen");
    expect(label("antigravity", "antigravity-default")).toBe("gemini-4-neon");
    expect(label("antigravity", "gemini-4-neon-low")).toBe("gemini-4-neon");
    expect(label("pi", "pi-local")).toBe("custom:pi");
    expect(label("pi", "/Users/jane/models/qwen-coder.gguf")).toBe("custom:pi");
  });

  it("reports closed service tiers from a tier option or a fast mode toggle", () => {
    const tier = (option: { id: string; value: string | boolean }) =>
      harnessTurnProperties(
        {
          driver: "codex",
          context: {
            modelSelection: {
              instanceId: HarnessInstanceId.make("codex"),
              model: "gpt-6-sol",
              options: [option],
            },
          },
          harnessTurn: turn("t", complete(1, 1)),
        },
        label,
      ).serviceTier;
    expect(tier({ id: "serviceTier", value: "ultrafast" })).toBe("ultrafast");
    expect(tier({ id: "serviceTier", value: "default" })).toBe("standard");
    expect(tier({ id: "serviceTier", value: "/home/me/secret" })).toBeUndefined();
    expect(tier({ id: "fastMode", value: true })).toBe("fast");
    expect(tier({ id: "fastMode", value: false })).toBe("standard");
  });
});
