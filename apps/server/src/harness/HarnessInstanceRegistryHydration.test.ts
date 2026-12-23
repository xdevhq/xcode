import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  SecretProviderId,
  SecretProviderKind,
  type ServerSettings,
} from "@xcode/contracts";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  deriveHarnessInstanceConfigMap,
  layerSettingsWatcher,
} from "./HarnessInstanceRegistryHydration.ts";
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
});
