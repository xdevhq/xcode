import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  defaultInstanceIdForDriver,
  HarnessDriverKind,
  HarnessInstanceId,
  type ServerHarness,
} from "@xcode/contracts";
import { createModelCapabilities } from "@xcode/shared/model";
import { assert, it } from "@effect/vitest";

import { hydrateCachedHarness, isCachedHarnessCorrelated } from "./harnessStatusCache.ts";

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const CODEX_DRIVER = HarnessDriverKind.make("codex");

const makeHarness = (
  harness: HarnessDriverKind,
  overrides?: Partial<ServerHarness>,
): ServerHarness => ({
  instanceId: defaultInstanceIdForDriver(harness),
  driver: harness,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-11T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

it.layer(NodeServices.layer)("harnessStatusCache", (it) => {
  it("hydrates cached provider status while preserving current settings-derived models", () => {
    const cachedCodex = makeHarness(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      models: [
        {
          slug: "gpt-5-mini",
          name: "GPT-5 Mini",
          provider: "test",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Cached message",
      skills: [
        {
          name: "github:gh-fix-ci",
          path: "/tmp/skills/gh-fix-ci/SKILL.md",
          enabled: true,
          displayName: "CI Debug",
        },
      ],
    });
    const fallbackCodex = makeHarness(CODEX_DRIVER, {
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          provider: "test",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Pending refresh",
    });

    assert.deepStrictEqual(
      hydrateCachedHarness({
        cachedHarness: cachedCodex,
        fallbackHarness: fallbackCodex,
      }),
      {
        ...fallbackCodex,
        models: [
          ...fallbackCodex.models,
          {
            slug: "gpt-5-mini",
            name: "GPT-5 Mini",
            provider: "test",
            isCustom: false,
            capabilities: emptyCapabilities,
          },
        ],
        installed: cachedCodex.installed,
        version: cachedCodex.version,
        status: cachedCodex.status,
        auth: cachedCodex.auth,
        checkedAt: cachedCodex.checkedAt,
        slashCommands: cachedCodex.slashCommands,
        skills: cachedCodex.skills,
        message: cachedCodex.message,
      },
    );
  });

  it("does not resurrect cached custom models that settings no longer declare", () => {
    const builtIn = {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      provider: "test",
      isCustom: false,
      capabilities: emptyCapabilities,
    } as const;
    const cachedCodex = makeHarness(CODEX_DRIVER, {
      models: [
        builtIn,
        {
          slug: "removed-custom",
          name: "removed-custom",
          provider: "test",
          isCustom: true,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const fallbackCodex = makeHarness(CODEX_DRIVER, { models: [builtIn] });

    assert.deepStrictEqual(
      hydrateCachedHarness({
        cachedHarness: cachedCodex,
        fallbackHarness: fallbackCodex,
      }).models,
      [builtIn],
    );
  });

  it("ignores stale cached enabled state when the provider is now disabled", () => {
    const cachedCodex = makeHarness(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      message: "Cached ready status",
    });
    const disabledFallback = makeHarness(CODEX_DRIVER, {
      enabled: false,
      installed: false,
      version: null,
      status: "disabled",
      auth: { status: "unknown" },
      message: "Codex is disabled in X Code settings.",
    });

    assert.deepStrictEqual(
      hydrateCachedHarness({
        cachedHarness: cachedCodex,
        fallbackHarness: disabledFallback,
      }),
      disabledFallback,
    );
  });

  it("rejects cached snapshots that are not correlated to the fallback instance", () => {
    const fallbackCodex = makeHarness(CODEX_DRIVER, {
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          provider: "test",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const legacyCachedCodex = {
      harness: HarnessDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-10T12:00:00.000Z",
      models: [
        {
          slug: "cached-legacy-model",
          name: "Cached Legacy Model",
          provider: "test",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      slashCommands: [],
      skills: [],
    } as unknown as ServerHarness;
    const mismatchedCachedCodex = makeHarness(CODEX_DRIVER, {
      instanceId: HarnessInstanceId.make("codex_personal"),
    });

    assert.strictEqual(
      isCachedHarnessCorrelated({
        cachedHarness: legacyCachedCodex,
        fallbackHarness: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedHarness({
        cachedHarness: legacyCachedCodex,
        fallbackHarness: fallbackCodex,
      }),
      fallbackCodex,
    );
    assert.strictEqual(
      isCachedHarnessCorrelated({
        cachedHarness: mismatchedCachedCodex,
        fallbackHarness: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedHarness({
        cachedHarness: mismatchedCachedCodex,
        fallbackHarness: fallbackCodex,
      }),
      fallbackCodex,
    );
  });
});
