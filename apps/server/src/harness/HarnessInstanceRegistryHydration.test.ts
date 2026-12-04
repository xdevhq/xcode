import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  SecretProviderId,
  SecretProviderKind,
  type ServerSettings,
} from "@xcode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HarnessHost from "@xcode/harness-core/server/HarnessHost";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  DEV_REPLAY_INSTANCE_ID,
  deriveHarnessInstanceConfigMap,
  layerSettingsWatcher,
  harnessHostLayer,
  seedDevReplayInstance,
} from "./HarnessInstanceRegistryHydration.ts";
import * as HarnessHostLive from "./HarnessHostLive.ts";
import { HarnessInstanceRegistryMutator } from "./HarnessInstanceRegistryMutator.ts";

const projectId = ProjectId.make("project-a");
const instanceId = HarnessInstanceId.make("codex_work");

function settingsWith(overrides: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

describe("deriveHarnessInstanceConfigMap", () => {
  it("turns a machine-disabled instance on when a project enables it", () => {
    const settings = settingsWith({
      harnessInstances: {
        [instanceId]: { driver: HarnessDriverKind.make("codex"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { harnessInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveHarnessInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({ driver: HarnessDriverKind.make("codex"), enabled: true });
  });

  it("clears a nested config.enabled:false flag when a project enables the instance", () => {
    const settings = settingsWith({
      harnessInstances: {
        [instanceId]: {
          driver: HarnessDriverKind.make("codex"),
          config: { enabled: false },
        },
      },
      projectSettingsOverrides: {
        [projectId]: { harnessInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveHarnessInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({
      driver: HarnessDriverKind.make("codex"),
      enabled: true,
      config: { enabled: true },
    });
  });

  it("does not revive an instance a project override references but settings no longer configure", () => {
    const settings = settingsWith({
      harnessInstances: {},
      projectSettingsOverrides: {
        [projectId]: { harnessInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveHarnessInstanceConfigMap(settings);

    expect(merged[instanceId]).toBeUndefined();
  });

  it("ignores a project override that disables an instance, leaving the machine's config in charge", () => {
    const settings = settingsWith({
      harnessInstances: {
        [instanceId]: { driver: HarnessDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { harnessInstances: { [instanceId]: { enabled: false } } },
      },
    });

    const merged = deriveHarnessInstanceConfigMap(settings);

    expect(merged[instanceId]).toBe(settings.harnessInstances[instanceId]);
  });
});

describe("seedDevReplayInstance", () => {
  const seed = (devUrl: URL | undefined) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      yield* seedDevReplayInstance().pipe(
        Effect.provideService(ServerConfig.ServerConfig, { ...config, devUrl }),
      );
      const settings = yield* ServerSettingsService;
      return (yield* settings.getSettings).harnessInstances[DEV_REPLAY_INSTANCE_ID];
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), { prefix: "xcode-dev-replay-seed-" }),
          ServerSettingsService.layerTest({
            harnessInstances: {
              [DEV_REPLAY_INSTANCE_ID]: {
                driver: HarnessDriverKind.make("acpRegistry"),
                displayName: "My replay",
                enabled: false,
                config: { source: "local", commandPath: "/old/node" },
              },
            },
          }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    );

  effectIt.effect("leaves settings alone outside dev", () =>
    seed(undefined).pipe(
      Effect.map((instance) =>
        expect(instance?.config).toEqual({ source: "local", commandPath: "/old/node" }),
      ),
    ),
  );

  effectIt.effect("points a dev server at the replay agent and keeps user edits", () =>
    seed(new URL("http://localhost:5733")).pipe(
      Effect.map((instance) => {
        expect(instance?.displayName).toBe("My replay");
        expect(instance?.enabled).toBe(false);
        expect(instance?.config).toMatchObject({
          source: "local",
          commandArgs: [expect.stringMatching(/scripts[/\\]dev-replay-agent\.ts$/)],
        });
      }),
    ),
  );
});

describe("layerSettingsWatcher", () => {
  const provider = (label: string) => ({
    [SecretProviderId.make("personal")]: {
      kind: SecretProviderKind.make("one_password"),
      label,
      config: { account: "my" },
    },
  });

  const watch = (initial: ServerSettings | undefined) =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettings>();
      const reconciled = yield* Queue.unbounded<void>();
      let reloads = 0;
      const mutator = Layer.succeed(HarnessInstanceRegistryMutator, {
        reconcile: () => Queue.offer(reconciled, undefined),
        reloadSecrets: () => Effect.sync(() => void reloads++),
        rebuild: () => Effect.void,
        applySecret: () => Effect.succeed([]),
      });
      yield* Layer.build(
        layerSettingsWatcher(Stream.fromQueue(changes), initial).pipe(Layer.provide(mutator)),
      );
      return {
        reloads: () => reloads,
        // Changes run one at a time, so the repeat's reconcile means the first one's reload decision is done.
        change: (settings: ServerSettings) =>
          Queue.offerAll(changes, [settings, settings]).pipe(
            Effect.andThen(Queue.take(reconciled)),
            Effect.andThen(Queue.take(reconciled)),
          ),
      };
    });

  effectIt.effect(
    "retries unreadable secrets when a secret provider changes, not when it is renamed",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const { reloads, change } = yield* watch(yield* settings.getSettings);

        yield* change(yield* settings.updateSettings({ secretProviders: provider("Personal") }));
        expect(reloads()).toBe(1);

        // A label is not read by any vault, so renaming a provider retries nothing.
        yield* change(yield* settings.updateSettings({ secretProviders: provider("Renamed") }));
        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );

  effectIt.effect(
    "compares a change queued during startup with the settings the registry started from",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const started = yield* settings.getSettings;
        const saved = yield* settings.updateSettings({ secretProviders: provider("Personal") });
        const { reloads, change } = yield* watch(started);

        yield* change(saved);

        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );
});

describe("harnessHostLayer", () => {
  const layerHostDeps = ServerConfig.layerTest(process.cwd(), {
    prefix: "harness-host-hydration-test",
  }).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
    Layer.provideMerge(Layer.mock(BackgroundPolicy.BackgroundPolicy)({})),
    Layer.provideMerge(ServerSettingsService.layerTest()),
  );

  effectIt.effect(
    "gives drivers trackAgent when a host without PortDiscovery was built first",
    () =>
      Effect.gen(function* () {
        const seen = new Map<string, HarnessHost.HarnessHost["Service"]>();
        const capture = (label: string) =>
          Layer.effectDiscard(
            Effect.map(HarnessHost.HarnessHost, (host) => {
              seen.set(label, host);
            }),
          );
        // Like server.ts: the ACP registry builds HarnessHostLive.layer before PortDiscovery exists.
        const early = capture("early").pipe(
          Layer.provide(HarnessHostLive.layer),
          Layer.provide(layerHostDeps),
        );
        const hydrated = capture("hydrated").pipe(
          Layer.provide(harnessHostLayer),
          Layer.provide(
            Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
          ),
          Layer.provide(layerHostDeps),
        );
        // Build in order on one memo map, so a reused early host would fail the hydrated check.
        const memoMap = yield* Layer.makeMemoMap;
        const scope = yield* Effect.scope;
        yield* Layer.buildWithMemoMap(early, memoMap, scope);
        yield* Layer.buildWithMemoMap(hydrated, memoMap, scope);
        expect(seen.size).toBe(2);
        expect(seen.get("early")?.trackAgent).toBeUndefined();
        expect(seen.get("hydrated")?.trackAgent).toBeTypeOf("function");
      }),
  );
});
