import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { describe, it, assert, expect } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  EnvironmentId,
  ClaudeSettings,
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  HarnessDriverKind,
  HarnessInstanceId,
  ServerSettings,
  ServerHarness,
  type ServerHarnessSlashCommand,
  type ServerHarnessUpdateState,
  type ServerSettings as ContractServerSettings,
} from "@xcode/contracts";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@xcode/shared/HostProcess";
import { WindowsShellEnvironment } from "@xcode/shared/shell";
import { deepMerge } from "@xcode/shared/Struct";
import { createModelCapabilities } from "@xcode/shared/model";
import { applyServerSettingsPatch } from "@xcode/shared/serverSettings";

import {
  checkCodexHarnessStatus,
  makePendingCodexHarness,
  type CodexAppServerHarnessSnapshot,
} from "./CodexHarness.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "./ClaudeModelCatalog.ts";
import { checkClaudeHarnessStatus, probeClaudeWorkspaceSnapshot } from "./ClaudeHarness.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { applyHarnessCompatibility } from "./harnessCompatibility.ts";
import * as ResetCreditCoordinator from "./resetCreditCoordinator.ts";
import * as HarnessLatestVersions from "@xcode/harness-core/server/HarnessLatestVersions";
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import * as HarnessSecretInputs from "@xcode/harness-core/server/HarnessSecretInputs";
import * as OpenCodeRuntime from "@xcode/harness-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@xcode/harness-opencode/server/OpenCodeServerLedger";
import * as HarnessEventLoggers from "@xcode/harness-core/server/HarnessEventLoggers";
import * as HarnessInstallationGate from "./HarnessInstallationGate.ts";
import * as HarnessInstanceRegistryHydration from "./HarnessInstanceRegistryHydration.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  readHarnessStatusCache,
  resolveHarnessStatusCachePath,
  writeHarnessStatusCache,
} from "./harnessStatusCache.ts";
import { COMPACT_SLASH_COMMAND } from "@xcode/harness-core/server/snapshotProbe";
import type {
  AnyHarnessDriver,
  HarnessInstance,
  HarnessWorkspaceSnapshot,
} from "@xcode/harness-core/server/driver";
import * as HarnessInstanceRegistry from "./HarnessInstanceRegistry.ts";
import * as HarnessInstanceRegistryMutator from "./HarnessInstanceRegistryMutator.ts";
import * as HarnessRegistry from "./HarnessRegistry.ts";
import { HarnessDriverError } from "@xcode/harness-core/server/errors";
import { mergeHarnessInstanceEnvironment } from "@xcode/harness-core/server/instanceEnvironment";
import { makeManualOnlyHarnessMaintenanceCapabilities } from "@xcode/harness-core/server/maintenanceResolver";
import * as SecretResolver from "@xcode/secret-provider-core/server/SecretResolver";
import * as HarnessHostPathWatcher from "./HarnessHostPathWatcher.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { harnessHostEnvironment } from "../policy/managedHarnesses.ts";
import { runUnlessUpdating } from "./harnessMaintenanceCommandCoordinator.ts";

const decodeServerHarness = Schema.decodeSync(ServerHarness);
const encodeServerHarness = Schema.encodeSync(ServerHarness);
const decodeServerSettings = Schema.decodeSync(ServerSettings);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodedDefaultServerSettings = encodeServerSettings(DEFAULT_SERVER_SETTINGS);

const disabledDefaultSlots = (
  ...drivers: ReadonlyArray<string>
): ContractServerSettings["harnessInstances"] =>
  Object.fromEntries(
    drivers.map((driver) => [
      HarnessInstanceId.make(driver),
      { driver: HarnessDriverKind.make(driver), enabled: false },
    ]),
  );

const defaultClaudeSettings: ClaudeSettings = Schema.decodeSync(ClaudeSettings)({});
const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const defaultCodexSettings: CodexSettings = Schema.decodeSync(CodexSettings)({});

process.env.XCODEAPP_CURSOR_ENABLED = "1";

const encoder = new TextEncoder();
const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");
const withBundledCompatibility = (snapshot: ServerHarness) =>
  applyHarnessCompatibility(
    snapshot,
    undefined,
    ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
  );

const layerUnusedMutator = Layer.effect(
  HarnessInstanceRegistryMutator.HarnessInstanceRegistryMutator,
  HarnessInstanceRegistry.makeHarnessInstanceRegistry<never>({
    drivers: [],
    configMap: {},
  }).pipe(Effect.map(({ mutator }) => mutator)),
).pipe(Layer.provide(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })));

const layerTestHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
).pipe(Layer.provideMerge(ModelManifest.layerTest));

const layerBackgroundPolicyAlwaysRun = Layer.succeed(
  BackgroundPolicy.BackgroundPolicy,
  BackgroundPolicy.BackgroundPolicy.of({
    reportClientActivity: () => Effect.void,
    removeRpcClient: () => Effect.void,
    snapshot: Effect.succeed({
      hostPower: {
        source: "unknown",
        idle: "unknown",
        idleSeconds: null,
        locked: "unknown",
        suspended: false,
        onBattery: "unknown",
        lowPowerMode: "unknown",
        thermalState: "unknown",
        stale: true,
        updatedAt: TEST_EPOCH,
      },
      leases: [],
      activeForegroundLeaseCount: 0,
      activeScopeKeys: [],
      shouldRunOpportunisticWork: true,
      updatedAt: TEST_EPOCH,
    }),
    shouldRunScopeWork: () => Effect.succeed(true),
    shouldRunOpportunisticWork: Effect.succeed(true),
    shouldRunHostWork: Effect.succeed(true),
  }),
);

const makeWorkspaceRescanHarness = Effect.gen(function* () {
  const instanceId = HarnessInstanceId.make("claude");
  const driver = HarnessDriverKind.make("claudeCode");
  const harness = {
    instanceId,
    driver,
    status: "ready",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    checkedAt: "1970-01-01T00:00:00.000Z",
    version: "1.0.0",
    models: [],
    slashCommands: [],
    skills: [],
  } as const satisfies ServerHarness;
  const scans = yield* Queue.unbounded<{
    readonly cwd: string;
    readonly result: Deferred.Deferred<HarnessWorkspaceSnapshot>;
  }>();
  const makeInstance = Effect.gen(function* () {
    const rescans = yield* Queue.unbounded<string>();
    const reports = yield* Queue.unbounded<string>();
    const instance: HarnessInstance = {
      instanceId,
      driverKind: driver,
      continuationIdentity: { driverKind: driver, continuationKey: "claude:rescan-test" },
      displayName: undefined,
      enabled: true,
      snapshot: {
        resolveMaintenance: () =>
          Effect.succeed(
            makeManualOnlyHarnessMaintenanceCapabilities({
              harness: driver,
              packageName: null,
            }),
          ),
        getSnapshot: Effect.succeed(harness),
        refresh: Effect.succeed(harness),
        streamChanges: Stream.empty,
        applyUsageLimits: () => Effect.void,
      },
      // A pull-based stream pulls the next report only after the registry queued the last.
      workspaceRescans: Stream.fromQueue(rescans).pipe(
        Stream.tap((cwd) => Queue.offer(reports, cwd)),
      ),
      snapshotForCwd: (cwd) =>
        Effect.gen(function* () {
          const result = yield* Deferred.make<HarnessWorkspaceSnapshot>();
          yield* Queue.offer(scans, { cwd, result });
          return yield* Deferred.await(result);
        }),
      orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
      textGeneration: {} as HarnessInstance["textGeneration"],
    };
    return { instance, rescans, reports };
  });
  const first = yield* makeInstance;
  const instances = yield* Ref.make([first.instance]);
  const changes = yield* PubSub.unbounded<void>();
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  const services = yield* Layer.build(
    HarnessRegistry.layer.pipe(
      Layer.provide(layerUnusedMutator),
      Layer.provideMerge(
        Layer.succeed(HarnessInstanceRegistry.HarnessInstanceRegistry, {
          getInstance: (id) =>
            Ref.get(instances).pipe(Effect.map((all) => all.find((i) => i.instanceId === id))),
          listInstances: Ref.get(instances),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: PubSub.subscribe(changes),
        }),
      ),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "xcode-workspace-rescan-" }),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ).pipe(Scope.provide(scope));
  const registry = yield* HarnessRegistry.HarnessRegistry.pipe(Effect.provide(services));
  const snapshot = (name: string): HarnessWorkspaceSnapshot => ({
    ...harness,
    skills: [{ name, path: `/workspace/${name}/SKILL.md`, enabled: true }],
  });
  const nextScan = Effect.fnUntraced(function* (cwd: string) {
    const scan = yield* Queue.take(scans);
    assert.equal(scan.cwd, cwd);
    return (name: string, workspaceModels?: HarnessWorkspaceSnapshot["workspaceModels"]) =>
      Deferred.succeed(scan.result, {
        ...snapshot(name),
        ...(workspaceModels ? { workspaceModels } : {}),
      });
  });
  const refresh = (cwd: string, fresh = false) =>
    registry.refreshWorkspaceSnapshot({ instanceId, cwd, fresh });
  const seed = Effect.fnUntraced(function* (cwd: string) {
    const pending = yield* refresh(cwd).pipe(Effect.forkChild);
    const complete = yield* nextScan(cwd);
    yield* complete("initial");
    yield* Fiber.join(pending);
  });
  // A later requested cwd reaching the serial consumer proves the previous rescan settled,
  // including when that rescan correctly publishes no change. Seed "/barrier" first; it rescans
  // to the skills it was seeded with, so it never stamps workspaceRescannedAt.
  const drainRescans = Effect.gen(function* () {
    yield* Queue.offer(first.rescans, "/barrier");
    const complete = yield* nextScan("/barrier");
    yield* complete("initial");
  });
  const skillsOf = (cwd: string) =>
    Effect.map(registry.getHarnesses, (harnesses) =>
      harnesses[0]?.workspaceSnapshots?.find((s) => s.cwd === cwd)?.skills?.map((s) => s.name),
    );
  const rescannedAtOf = Effect.map(
    registry.getHarnesses,
    (harnesses) => harnesses[0]?.workspaceRescannedAt,
  );
  return {
    first,
    makeInstance,
    instances,
    changes,
    registry,
    scans,
    nextScan,
    refresh,
    seed,
    drainRescans,
    skillsOf,
    rescannedAtOf,
  };
});

function selectDescriptor(
  id: string,
  label: string,
  options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
) {
  return {
    id,
    label,
    type: "select" as const,
    options: [...options],
    ...(options.find((option) => option.isDefault)?.id
      ? { currentValue: options.find((option) => option.isDefault)?.id }
      : {}),
  };
}

function booleanDescriptor(id: string, label: string) {
  return {
    id,
    label,
    type: "boolean" as const,
  };
}

type TestClaudeCapabilities = {
  readonly email: string | undefined;
  readonly subscriptionType: string | undefined;
  readonly tokenSource: string | undefined;
  readonly apiKeySource: string | undefined;
  readonly apiProvider: string | undefined;
  readonly slashCommands: ReadonlyArray<ServerHarnessSlashCommand>;
  readonly models?: ReadonlyArray<ModelInfo>;
};

function claudeCapabilities(overrides: Partial<TestClaudeCapabilities> = {}) {
  return () =>
    Effect.succeed({
      email: undefined,
      subscriptionType: undefined,
      tokenSource: undefined,
      apiKeySource: undefined,
      apiProvider: undefined,
      slashCommands: [],
      ...overrides,
    });
}

function mockHandle(result: { stdout: string; stderr: string; code: number }) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.code)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(result.code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout)),
    stderr: Stream.make(encoder.encode(result.stderr)),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function layerMockSpawner(
  handler: (args: ReadonlyArray<string>) => {
    stdout: string;
    stderr: string;
    code: number;
  },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const args =
        command._tag === "StandardCommand"
          ? command.args.map((arg) => (typeof arg === "string" ? arg : Redacted.value(arg)))
          : [];
      return Effect.succeed(mockHandle(handler(args)));
    }),
  );
}

// A Codex CLI on disk whose `app-server` and `--version` behave as `script` says.
const writeFakeCodexCli = Effect.fn("writeFakeCodexCli")(function* (script: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "xcode-fake-codex-" });
  const binaryPath = path.join(directory, "codex");
  yield* fs.writeFileString(binaryPath, `#!/bin/sh\n${script}\n`);
  yield* fs.chmod(binaryPath, 0o755);
  return { directory, binaryPath };
});

// The npm `@openai/codex` 0.1 CLI treats `app-server` as a prompt and exits 1.
const OBSOLETE_CODEX_APP_SERVER = `echo "Missing OpenAI API key." >&2; exit 1`;

const codexModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    selectDescriptor("reasoningEffort", "Reasoning", [
      { id: "high", label: "High", isDefault: true },
      { id: "low", label: "Low" },
    ]),
    booleanDescriptor("fastMode", "Fast Mode"),
  ],
}) satisfies NonNullable<ServerHarness["models"][number]["capabilities"]>;

function makeCodexProbeSnapshot(
  input: Partial<CodexAppServerHarnessSnapshot> = {},
): CodexAppServerHarnessSnapshot {
  return {
    version: "1.0.0",
    account: {
      account: {
        type: "chatgpt",
        email: "test@example.com",
        planType: "pro",
      },
      requiresOpenaiAuth: false,
    },
    models: [
      {
        slug: "gpt-live-codex",
        name: "GPT Live Codex",
        provider: "test",
        isCustom: false,
        capabilities: codexModelCapabilities,
      },
    ],
    skills: [],
    ...input,
  };
}

function makeMutableServerSettingsService(
  initial: ContractServerSettings = DEFAULT_SERVER_SETTINGS,
) {
  return Effect.gen(function* () {
    const settingsRef = yield* Ref.make(initial);
    const changes = yield* PubSub.unbounded<ContractServerSettings>();

    return {
      start: Effect.void,
      ready: Effect.void,
      getSettings: Ref.get(settingsRef),
      updateSettings: (patch) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(settingsRef);
          const next = applyServerSettingsPatch(current, patch);
          encodeServerSettings(next);
          yield* Ref.set(settingsRef, next);
          yield* PubSub.publish(changes, next);
          return next;
        }),
      updateHarnessInstance: (mutation, patch = {}) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(settingsRef);
          const next = ServerSettingsModule.applyHarnessInstanceMutation(
            applyServerSettingsPatch(current, patch),
            mutation,
          );
          encodeServerSettings(next);
          yield* Ref.set(settingsRef, next);
          yield* PubSub.publish(changes, next);
          return next;
        }),
      updateProjectMcpServer: () => Effect.die("Unexpected MCP server update"),
      imessageWebhookToken: () => Effect.die("Unexpected iMessage webhook token request"),
      updateProjectSettingsOverrides: () => Effect.die("Unexpected project settings update"),
      withSettingsSnapshot: (use) => Ref.get(settingsRef).pipe(Effect.flatMap(use)),
      get streamChanges() {
        return Stream.fromPubSub(changes);
      },
      get subscribeChanges() {
        return PubSub.subscribe(changes).pipe(
          Effect.map((subscription) => Stream.fromSubscription(subscription)),
        );
      },
    } satisfies ServerSettingsModule.ServerSettingsService["Service"];
  });
}

const awaitPersistedHarness = (
  registry: HarnessRegistry.HarnessRegistry["Service"],
  checkedAt: string,
) =>
  registry.streamChanges.pipe(
    Stream.filter((harnesses) => harnesses.some((harness) => harness.checkedAt === checkedAt)),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped,
  );

const codexUpdateSnapshot = (advisory: "current" | "behind_latest") =>
  ({
    instanceId: HarnessInstanceId.make("codex"),
    driver: HarnessDriverKind.make("codex"),
    status: "ready",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    checkedAt: "2026-06-10T00:00:00.000Z",
    version: "1.0.0",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: advisory,
      currentVersion: "1.0.0",
      latestVersion: advisory === "current" ? "1.0.0" : "2.0.0",
      updateCommand: null,
      canUpdate: true,
      checkedAt: "2026-06-10T00:00:00.000Z",
      message: null,
    },
  }) as const satisfies ServerHarness;

const makeUpdateState = (status: "unchanged" | "running") =>
  ({
    status,
    startedAt: "2026-06-10T00:00:00.000Z",
    finishedAt: status === "running" ? null : "2026-06-10T00:01:00.000Z",
    message: `update ${status}`,
    output: null,
  }) satisfies ServerHarnessUpdateState;

// One Codex instance whose probe returns whatever `snapshot` currently holds.
const buildRegistryOverSnapshot = Effect.fn("buildRegistryOverSnapshot")(function* (
  snapshot: Ref.Ref<ServerHarness>,
) {
  const driver = HarnessDriverKind.make("codex");
  const instance = {
    instanceId: HarnessInstanceId.make("codex"),
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: "codex:instance:codex" },
    displayName: undefined,
    enabled: true,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyHarnessMaintenanceCapabilities({ harness: driver, packageName: null }),
        ),
      getSnapshot: Ref.get(snapshot),
      refresh: Ref.get(snapshot),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    },
    orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
    textGeneration: {} as HarnessInstance["textGeneration"],
  } satisfies HarnessInstance;
  const layerInstanceRegistry = Layer.succeed(HarnessInstanceRegistry.HarnessInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === instance.instanceId ? instance : undefined),
    listInstances: Effect.succeed([instance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
  });
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  return yield* Layer.build(
    HarnessRegistry.layer.pipe(
      Layer.provide(layerUnusedMutator),
      Layer.provideMerge(layerInstanceRegistry),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "xcode-harness-registry-update-state-" }),
      ),
      Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ).pipe(Scope.provide(scope));
});

const layerDefaultCodexAndSecrets = Layer.mergeAll(
  ServerSecretStore.layer,
  CodexInstallation.CodexInstallation.layer.pipe(
    Layer.provide(Layer.succeed(HostProcess.Environment, {})),
  ),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "xcode-harness-registry-defaults-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
      layerTestHttpClient,
      NodeServices.layer,
      NodeCrypto.layer,
    ),
  ),
);

const layerTestNodeServices = Layer.mergeAll(
  HarnessLatestVersions.layer,
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.succeed(
    CodexManagedTokenBroker.CodexManagedTokenBroker,
    CodexManagedTokenBroker.CodexManagedTokenBroker.of({
      endpoint: Effect.succeed("unused-private-pipe"),
      awaitIdle: Effect.void,
    }),
  ),
  layerDefaultCodexAndSecrets,
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
  }),
  // A login shell that prints nothing, so refreshes never take PATH from the developer's profile.
  Layer.effect(
    HostProcess.Environment,
    Effect.sync(() => ({ ...process.env, SHELL: "/usr/bin/true" })),
  ),
  // An empty home, so the developer's own Claude settings never reach provider probes.
  Layer.effect(
    HostProcess.HomeDirectory,
    Effect.gen(function* () {
      return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    }),
  ).pipe(Layer.provide(NodeServices.layer)),
);

it.layer(
  Layer.mergeAll(layerTestNodeServices, ServerSettingsModule.layerTest(), layerTestHttpClient),
)("HarnessRegistry", (it) => {
  describe("checkCodexHarnessStatus", () => {
    it.effect.each([
      { reasoningEffort: "low", expected: "low" },
      { reasoningEffort: "none", expected: "high" },
    ])(
      "uses a configured Codex effort of $reasoningEffort only on models that advertise it",
      ({ reasoningEffort, expected }) =>
        Effect.gen(function* () {
          const status = yield* checkCodexHarnessStatus(
            decodeCodexSettings({ customModels: ["private-model"] }),
            () => Effect.succeed(makeCodexProbeSnapshot({ reasoningEffort })),
          );
          const defaults = status.models.map((model) => {
            const effort = model.capabilities?.optionDescriptors?.find(
              (descriptor) => descriptor.id === "reasoningEffort",
            );
            assert.ok(effort?.type === "select");
            return [
              model.slug,
              effort.currentValue,
              effort.options.filter((option) => option.isDefault).map((option) => option.id),
            ];
          });
          assert.deepEqual(defaults, [
            ["gpt-live-codex", expected, [expected]],
            ["private-model", "high", ["high"]],
          ]);
        }),
    );

    it.effect("uses the app-server account and model list for provider status", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexHarnessStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({
              skills: [
                {
                  name: "github:gh-fix-ci",
                  path: "/Users/test/.codex/skills/gh-fix-ci/SKILL.md",
                  enabled: true,
                  displayName: "CI Debug",
                  shortDescription: "Debug failing GitHub Actions checks",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.installed, true);
        assert.strictEqual(status.version, "1.0.0");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "chatgpt");
        assert.strictEqual(status.auth.label, "ChatGPT Pro 200 Subscription");
        assert.strictEqual(status.auth.email, "test@example.com");
        assert.deepStrictEqual(status.setup, { canAuthenticate: false, canInstall: false });
        assert.deepStrictEqual(status.models, [
          {
            slug: "gpt-live-codex",
            name: "GPT Live Codex",
            provider: "test",
            isCustom: false,
            capabilities: codexModelCapabilities,
          },
        ]);
        assert.deepStrictEqual(status.skills, [
          {
            name: "github:gh-fix-ci",
            path: "/Users/test/.codex/skills/gh-fix-ci/SKILL.md",
            enabled: true,
            displayName: "CI Debug",
            shortDescription: "Debug failing GitHub Actions checks",
          },
        ]);
        assert.deepStrictEqual(status.slashCommands.slice(1), [
          {
            name: "goal",
            description: "Set a goal Codex keeps working toward until it is done",
            input: { hint: "Objective, or pause, resume, clear" },
          },
          {
            name: "feedback",
            description: "Send this thread and Codex logs to OpenAI",
            input: { hint: "Describe the issue (optional)" },
          },
        ]);
      }),
    );

    it.effect("returns unauthenticated when app-server requires OpenAI auth", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexHarnessStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({
              account: {
                account: null,
                requiresOpenaiAuth: true,
              },
            }),
          ),
        );

        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.strictEqual(
          status.message,
          "Codex CLI is not signed in. Sign in from Codex's provider settings, or run `codex login`.",
        );
        assert.deepStrictEqual(status.usageLimits?.unavailable, {
          reason: "probeFailed",
          message:
            "Codex CLI is not signed in. Sign in from Codex's provider settings, or run `codex login`.",
        });
      }),
    );

    it.effect("returns ready with unknown auth when app-server does not require OpenAI auth", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexHarnessStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({
              account: {
                account: null,
                requiresOpenaiAuth: false,
              },
            }),
          ),
        );

        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "unknown");
      }),
    );

    it.effect("reads the version of a Codex CLI too old to run app-server (#20351)", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const codexHome = yield* FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "xcode-codex-home-" })),
        );
        const { binaryPath } = yield* writeFakeCodexCli(
          [
            `if [ "$1" = "--version" ]; then`,
            // The fallback runs with the provider's environment and CODEX_HOME.
            `  [ "$CODEX_HOME" = "${codexHome}" ] && [ "$FAKE_CODEX_ENV" = "kept" ] || exit 2`,
            `  echo 0.1.4161006; exit 0`,
            `fi`,
            OBSOLETE_CODEX_APP_SERVER,
          ].join("\n"),
        );
        const settings = decodeCodexSettings({ binaryPath, homePath: codexHome });

        const status = yield* checkCodexHarnessStatus(settings, undefined, {
          ...process.env,
          FAKE_CODEX_ENV: "kept",
        });

        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.installed, true);
        assert.strictEqual(status.version, "0.1.4161006");
        assert.match(status.message ?? "", /^Codex app-server provider probe failed: /);
        const classified = withBundledCompatibility({
          ...status,
          instanceId: HarnessInstanceId.make("codex"),
          driver: HarnessDriverKind.make("codex"),
        });
        assert.strictEqual(classified.compatibilityAdvisory?.status, "broken");
      }),
    );

    it.effect("keeps Codex's built-in slash commands when the app-server probe fails", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const { binaryPath } = yield* writeFakeCodexCli(
          [`if [ "$1" = "--version" ]; then echo 0.174.0; exit 0; fi`, `exit 1`].join("\n"),
        );
        const settings = decodeCodexSettings({ binaryPath });

        const status = yield* checkCodexHarnessStatus(settings);

        assert.strictEqual(status.status, "error");
        assert.deepStrictEqual(
          status.slashCommands.map((command) => command.name),
          ["compact", "goal", "feedback"],
        );
      }),
    );

    it.effect("does not adopt a version from a non-Codex binary's --version output (#40696)", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const { binaryPath } = yield* writeFakeCodexCli(
          [
            `if [ "$1" = "--version" ]; then printf 'noop tool 4.0.0\\n1.2.3\\n'; exit 0; fi`,
            `echo "noop: a wrapper, not Codex"; exit 1`,
          ].join("\n"),
        );

        const status = yield* checkCodexHarnessStatus(decodeCodexSettings({ binaryPath }));

        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.version, null);
      }),
    );

    it.effect("keeps Codex's built-in slash commands before the first probe finishes", () =>
      Effect.gen(function* () {
        const status = yield* makePendingCodexHarness(defaultCodexSettings);

        assert.deepStrictEqual(
          status.slashCommands.map((command) => command.name),
          ["compact", "goal", "feedback"],
        );
      }),
    );
  });

  describe("HarnessRegistry.layer", () => {
    it("marks folder catalogs pending when a machine refresh changes the machine models", () => {
      const machineModel = {
        slug: "opencode/big-pickle",
        name: "Big Pickle",
        provider: "test",
        isCustom: false,
        capabilities: null,
      } satisfies ServerHarness["models"][number];
      const projectModel = { ...machineModel, slug: "uni/medium-gpt", name: "Medium GPT" };
      const addedModel = { ...machineModel, slug: "opencode/new", name: "New" };
      const harness = {
        instanceId: HarnessInstanceId.make("opencode"),
        driver: HarnessDriverKind.make("opencode"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-03-25T00:00:00.000Z",
        version: "2.0.0",
        models: [machineModel],
        slashCommands: [],
        skills: [],
      } satisfies ServerHarness;
      const withCatalog = HarnessRegistry.upsertHarnessWorkspaceSnapshot(
        HarnessRegistry.upsertHarnessWorkspaceSnapshot(harness, "/project", {
          ...harness,
          workspaceModels: [machineModel, projectModel],
        }),
        "/plain",
        harness,
      );

      const unchanged = HarnessRegistry.mergeHarnessSnapshot(withCatalog, harness);
      assert.deepStrictEqual(
        unchanged.workspaceSnapshots?.map((snapshot) => snapshot.cwd),
        ["/project", "/plain"],
      );
      // A machine health refresh must not read as a rescan, nor erase the last one.
      const rescanned = { ...withCatalog, workspaceRescannedAt: "2026-03-25T00:01:00.000Z" };
      assert.equal(
        HarnessRegistry.mergeHarnessSnapshot(rescanned, harness).workspaceRescannedAt,
        "2026-03-25T00:01:00.000Z",
      );
      assert.equal(
        HarnessRegistry.mergeHarnessSnapshot(rescanned, {
          ...harness,
          workspaceRescannedAt: "2026-03-25T00:02:00.000Z",
        }).workspaceRescannedAt,
        "2026-03-25T00:02:00.000Z",
      );
      assert.equal(unchanged.workspaceRescannedAt, undefined);
      const changed = HarnessRegistry.mergeHarnessSnapshot(withCatalog, {
        ...harness,
        models: [machineModel, addedModel],
      });
      assert.deepStrictEqual(
        changed.workspaceSnapshots?.map(({ cwd, models, modelsPending }) => ({
          cwd,
          models,
          modelsPending,
        })),
        [
          { cwd: "/project", models: [machineModel, projectModel], modelsPending: true },
          // Its folder may define a model the machine catalog just dropped.
          { cwd: "/plain", models: undefined, modelsPending: true },
        ],
      );
    });

    it("stores workspace skills, commands and options without changing machine metadata", () => {
      const harness = {
        instanceId: HarnessInstanceId.make("codex"),
        driver: HarnessDriverKind.make("codex"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-03-25T00:00:00.000Z",
        version: "1.0.0",
        models: [],
        slashCommands: [{ name: "global" }],
        skills: [{ name: "global", path: "/global/SKILL.md", enabled: true }],
      } satisfies ServerHarness;
      const projectModels = [
        {
          slug: "project-model",
          name: "Project Model",
          provider: "test",
          isCustom: false,
          capabilities: null,
        },
      ] satisfies ServerHarness["models"];
      const scopedSnapshot = {
        ...harness,
        checkedAt: "2026-03-25T00:01:00.000Z",
        slashCommands: [{ name: "project" }],
        skills: [{ name: "project", path: "/project/SKILL.md", enabled: true }],
        workspaceModels: projectModels,
        optionDescriptors: [
          {
            id: "agent",
            label: "Agent",
            type: "select",
            options: [{ id: "readonly", label: "Readonly" }],
          },
        ],
      } satisfies HarnessWorkspaceSnapshot;

      const result = HarnessRegistry.upsertHarnessWorkspaceSnapshot(
        harness,
        "/project",
        scopedSnapshot,
      );

      assert.deepStrictEqual(result.slashCommands, harness.slashCommands);
      assert.deepStrictEqual(result.skills, harness.skills);
      assert.strictEqual(result.models, harness.models);
      const decoded = decodeServerHarness(encodeServerHarness(result));
      assert.deepStrictEqual(decoded.workspaceSnapshots, [
        {
          cwd: "/project",
          checkedAt: scopedSnapshot.checkedAt,
          slashCommands: scopedSnapshot.slashCommands,
          skills: scopedSnapshot.skills,
          optionDescriptors: scopedSnapshot.optionDescriptors,
          models: projectModels,
        },
      ]);

      const pendingSnapshot = {
        ...scopedSnapshot,
        slashCommands: [COMPACT_SLASH_COMMAND],
        slashCommandsPending: true,
        workspaceModelsPending: true,
      } satisfies HarnessWorkspaceSnapshot;
      const partial = HarnessRegistry.upsertHarnessWorkspaceSnapshot(
        result,
        "/project",
        pendingSnapshot,
      );
      assert.deepStrictEqual(partial.workspaceSnapshots?.[0]?.slashCommands, [{ name: "project" }]);
      assert.strictEqual(partial.workspaceSnapshots?.[0]?.slashCommandsPending, true);
      assert.deepStrictEqual(partial.workspaceSnapshots?.[0]?.models, projectModels);
      assert.strictEqual(partial.workspaceSnapshots?.[0]?.modelsPending, true);
      const otherProject = HarnessRegistry.upsertHarnessWorkspaceSnapshot(
        partial,
        "/other-project",
        pendingSnapshot,
      );
      assert.deepStrictEqual(otherProject.workspaceSnapshots?.[1]?.slashCommands, [
        COMPACT_SLASH_COMMAND,
      ]);
      const recovered = HarnessRegistry.upsertHarnessWorkspaceSnapshot(partial, "/project", {
        ...scopedSnapshot,
        slashCommands: [COMPACT_SLASH_COMMAND, { name: "replacement" }],
      });
      assert.deepStrictEqual(recovered.workspaceSnapshots?.[0]?.slashCommands, [
        COMPACT_SLASH_COMMAND,
        { name: "replacement" },
      ]);
      assert.strictEqual(recovered.workspaceSnapshots?.[0]?.slashCommandsPending, undefined);
      assert.deepStrictEqual(recovered.workspaceSnapshots?.[0]?.models, projectModels);
      assert.strictEqual(recovered.workspaceSnapshots?.[0]?.modelsPending, undefined);
      const withoutModels = HarnessRegistry.upsertHarnessWorkspaceSnapshot(recovered, "/project", {
        ...scopedSnapshot,
        workspaceModels: undefined,
      });
      assert.strictEqual(withoutModels.workspaceSnapshots?.[0]?.models, undefined);

      const { optionDescriptors, ...failedSnapshot } = scopedSnapshot;
      const firstFailure = HarnessRegistry.upsertHarnessWorkspaceSnapshot(
        harness,
        "/project",
        failedSnapshot,
      );
      assert.strictEqual(
        Object.hasOwn(firstFailure.workspaceSnapshots![0]!, "optionDescriptors"),
        false,
      );
      const failedOtherProject = HarnessRegistry.upsertHarnessWorkspaceSnapshot(
        recovered,
        "/other-project",
        failedSnapshot,
      );
      assert.strictEqual(
        Object.hasOwn(failedOtherProject.workspaceSnapshots![1]!, "optionDescriptors"),
        false,
      );

      for (const clearedDescriptors of [[], [{ ...optionDescriptors[0]!, options: [] }]]) {
        const cleared = HarnessRegistry.upsertHarnessWorkspaceSnapshot(recovered, "/project", {
          ...scopedSnapshot,
          optionDescriptors: clearedDescriptors,
        });
        assert.deepStrictEqual(
          cleared.workspaceSnapshots?.[0]?.optionDescriptors,
          clearedDescriptors,
        );
      }

      const failedRefresh = HarnessRegistry.upsertHarnessWorkspaceSnapshot(
        failedOtherProject,
        "/project",
        failedSnapshot,
      );
      assert.deepStrictEqual(
        failedRefresh.workspaceSnapshots?.[1]?.optionDescriptors,
        optionDescriptors,
      );
    });

    it("preserves previously discovered provider models when a refresh returns none", () => {
      const previousHarness = {
        instanceId: HarnessInstanceId.make("cursor"),
        driver: HarnessDriverKind.make("cursor"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-04-14T00:00:00.000Z",
        version: "2026.04.09-f2b0fcd",
        models: [
          {
            slug: "claude-opus-4-6",
            name: "Opus 4.6",
            provider: "test",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                selectDescriptor("reasoning", "Reasoning", [
                  { id: "high", label: "High", isDefault: true },
                ]),
                booleanDescriptor("fastMode", "Fast Mode"),
                booleanDescriptor("thinking", "Thinking"),
              ],
            }),
          },
        ],
        slashCommands: [{ name: "review", description: "Review changes" }],
        skills: [
          {
            name: "typescript",
            description: "TypeScript help",
            path: "/skills/typescript/SKILL.md",
            enabled: true,
          },
        ],
      } as const satisfies ServerHarness;
      const refreshedHarness = {
        ...previousHarness,
        status: "warning",
        checkedAt: "2026-04-14T00:01:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      } satisfies ServerHarness;

      assert.deepStrictEqual(
        HarnessRegistry.mergeHarnessSnapshot(previousHarness, refreshedHarness).models,
        [...previousHarness.models],
      );
      assert.deepStrictEqual(
        HarnessRegistry.mergeHarnessSnapshot(previousHarness, refreshedHarness).slashCommands,
        [],
      );
      assert.deepStrictEqual(
        HarnessRegistry.mergeHarnessSnapshot(previousHarness, refreshedHarness).skills,
        [],
      );
    });

    it("does not bring back models on a provider that is now unavailable", () => {
      const providerModel = (slug: string, provider: string) => ({
        slug,
        name: slug,
        provider,
        isCustom: false,
        capabilities: null,
      });
      const previousHarness = {
        instanceId: HarnessInstanceId.make("fx"),
        driver: HarnessDriverKind.make("fx"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-04-14T00:00:00.000Z",
        version: "0.0.17",
        models: [providerModel("gateway:a", "Gateway"), providerModel("codex:b", "Codex")],
        providers: [{ name: "Gateway" }, { name: "Codex" }],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerHarness;
      const refreshedHarness = {
        ...previousHarness,
        status: "warning",
        models: [],
        providers: [{ name: "Gateway" }, { name: "Codex", unavailableReason: "Signed out." }],
      } satisfies ServerHarness;

      assert.deepStrictEqual(
        HarnessRegistry.mergeHarnessSnapshot(previousHarness, refreshedHarness).models,
        [previousHarness.models[0]],
      );
    });

    it("retains ACP Registry models while discovery has not completed", () => {
      const previousHarness = {
        instanceId: HarnessInstanceId.make("acpRegistry_codex"),
        driver: HarnessDriverKind.make("acpRegistry"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-08-13T00:00:00.000Z",
        version: "1.2.0",
        models: [
          {
            slug: "gpt-5.6-sol",
            name: "GPT-5.6-Sol",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerHarness;
      const checkingHarness = {
        ...previousHarness,
        checkedAt: "2026-08-13T00:01:00.000Z",
        auth: { status: "unknown" },
        message: "Checking ACP authentication, models, and commands in the background...",
        models: [
          {
            slug: "default",
            name: "Default",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
        ],
      } satisfies ServerHarness;
      const confirmedCheckingHarness = {
        ...checkingHarness,
        auth: { status: "authenticated" },
      } satisfies ServerHarness;
      const failedProbeHarness = {
        ...checkingHarness,
        status: "warning",
        message: "ACP discovery failed.",
      } satisfies ServerHarness;

      assert.deepStrictEqual(
        HarnessRegistry.mergeHarnessSnapshot(previousHarness, checkingHarness).models,
        [
          {
            slug: "default",
            name: "Default",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "gpt-5.6-sol",
            name: "GPT-5.6-Sol",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
        ],
      );
      assert.deepStrictEqual(
        HarnessRegistry.mergeHarnessSnapshot(previousHarness, confirmedCheckingHarness).models,
        [
          {
            slug: "default",
            name: "Default",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "gpt-5.6-sol",
            name: "GPT-5.6-Sol",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
        ],
      );
      assert.deepStrictEqual(
        HarnessRegistry.mergeHarnessSnapshot(previousHarness, failedProbeHarness).models,
        [
          {
            slug: "default",
            name: "Default",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "gpt-5.6-sol",
            name: "GPT-5.6-Sol",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
        ],
      );
    });

    it("keeps a cached select default when a model reports the same choices without one", () => {
      const thoughtLevel = (currentValue?: string) => ({
        id: "thought_level",
        label: "Thinking Level",
        type: "select" as const,
        options: [
          { id: "low", label: "low" },
          { id: "high", label: "high" },
        ],
        ...(currentValue ? { currentValue } : {}),
      });
      const harness = (currentValue?: string) =>
        ({
          instanceId: HarnessInstanceId.make("antigravity"),
          driver: HarnessDriverKind.make("antigravity"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-12-08T00:00:00.000Z",
          version: "1.0.0",
          models: [
            {
              slug: "gemini-b",
              name: "Gemini B",
              provider: "test",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [thoughtLevel(currentValue)],
              }),
            },
          ],
          slashCommands: [],
          skills: [],
        }) satisfies ServerHarness;

      const merged = HarnessRegistry.mergeHarnessSnapshot(harness("high"), harness());

      assert.deepStrictEqual(merged.models[0]?.capabilities?.optionDescriptors, [
        thoughtLevel("high"),
      ]);
    });

    it("drops cursor models a completed listing no longer returns", () => {
      const previousHarness = {
        instanceId: HarnessInstanceId.make("cursor"),
        driver: HarnessDriverKind.make("cursor"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-10-30T00:00:00.000Z",
        version: "1.0.0",
        models: [
          {
            slug: "current-model",
            name: "Current",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "retired-model",
            name: "Retired",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerHarness;
      const refreshedHarness = {
        ...previousHarness,
        checkedAt: "2026-10-30T00:01:00.000Z",
        models: [previousHarness.models[0]],
      } satisfies ServerHarness;
      const failedHarness = {
        ...refreshedHarness,
        status: "error",
      } satisfies ServerHarness;

      assert.deepStrictEqual(
        HarnessRegistry.mergeHarnessSnapshot(previousHarness, refreshedHarness).models,
        [previousHarness.models[0]],
      );
      assert.deepStrictEqual(
        HarnessRegistry.mergeHarnessSnapshot(previousHarness, failedHarness).models,
        [...previousHarness.models],
      );
    });

    it("marks a ready catalog retained for one failed check", () => {
      const readyHarness = {
        instanceId: HarnessInstanceId.make("codex"),
        driver: HarnessDriverKind.make("codex"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-10-30T00:00:00.000Z",
        version: "1.0.0",
        models: [
          {
            slug: "gpt-5.5",
            name: "GPT-5.5",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerHarness;
      const failedHarness = {
        ...readyHarness,
        status: "error",
        auth: { status: "unknown" },
        checkedAt: "2026-10-30T00:01:00.000Z",
        models: [],
      } as const satisfies ServerHarness;
      const merge = HarnessRegistry.mergeHarnessSnapshot;

      const failedOnce = merge(readyHarness, failedHarness);
      assert.deepStrictEqual(failedOnce.models, [...readyHarness.models]);
      assert.strictEqual(failedOnce.modelsRetained, true);
      assert.strictEqual(merge(failedOnce, failedHarness).modelsRetained, true);
      assert.strictEqual(
        merge(failedOnce, { ...failedHarness, checkedAt: "2026-10-30T00:02:00.000Z" })
          .modelsRetained,
        undefined,
      );
      assert.strictEqual(merge(failedOnce, readyHarness).modelsRetained, undefined);
      const customOnly = {
        ...readyHarness,
        models: [
          {
            slug: "bailian",
            name: "bailian",
            provider: "test",
            isCustom: true,
            capabilities: null,
          },
        ],
      } satisfies ServerHarness;
      assert.strictEqual(
        merge(customOnly, { ...failedHarness, models: customOnly.models }).modelsRetained,
        true,
      );
      assert.strictEqual(
        merge(readyHarness, { ...failedHarness, installed: false }).modelsRetained,
        undefined,
      );
      assert.strictEqual(
        merge(readyHarness, { ...failedHarness, auth: { status: "unauthenticated" } })
          .modelsRetained,
        undefined,
      );
    });

    it.each(["kiro", "claudeAgent"] as const)(
      "keeps %s models a ready probe can omit",
      (driver) => {
        const previousHarness = {
          instanceId: HarnessInstanceId.make(driver),
          driver: HarnessDriverKind.make(driver),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-10-30T00:00:00.000Z",
          version: "1.0.0",
          models: [
            {
              slug: "built-in-model",
              name: "Built-in",
              provider: "test",
              isCustom: false,
              capabilities: null,
            },
            {
              slug: "listed-model",
              name: "Listed",
              provider: "test",
              isCustom: false,
              capabilities: null,
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerHarness;
        const partialHarness = {
          ...previousHarness,
          checkedAt: "2026-10-30T00:01:00.000Z",
          models: [previousHarness.models[0]],
          ...(driver === "claudeAgent" ? { modelsIncomplete: true } : {}),
        } satisfies ServerHarness;

        assert.deepStrictEqual(
          HarnessRegistry.mergeHarnessSnapshot(previousHarness, partialHarness).models,
          [...previousHarness.models],
        );
      },
    );

    it("drops a Claude gateway model the same gateway no longer lists (#43603)", () => {
      const auth = {
        status: "authenticated",
        type: "customEndpoint",
        label: "Custom API endpoint",
        endpoint: "http://127.0.0.1:15721",
      } as const;
      const previousHarness = {
        instanceId: HarnessInstanceId.make("claudeAgent"),
        driver: HarnessDriverKind.make("claudeAgent"),
        status: "ready",
        enabled: true,
        installed: true,
        auth,
        checkedAt: "2026-11-25T00:00:00.000Z",
        version: "2.1.332",
        models: [
          {
            slug: "claude-sonnet-5-5",
            name: "Sonnet 5.5",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "gw--model:free[1m]",
            name: "gw--model:free",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "gw--model:free",
            name: "gw--model:free",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerHarness;
      const refreshedHarness = {
        ...previousHarness,
        checkedAt: "2026-11-26T00:00:00.000Z",
        models: [previousHarness.models[0], previousHarness.models[1]],
      } satisfies ServerHarness;

      assert.deepStrictEqual(
        HarnessRegistry.mergeHarnessSnapshot(previousHarness, refreshedHarness).models.map(
          (model) => model.slug,
        ),
        ["claude-sonnet-5-5", "gw--model:free[1m]"],
      );
    });

    it("retains stale OpenCode models when a refresh fails or lists none", () => {
      const previousHarness = {
        instanceId: HarnessInstanceId.make("opencode"),
        driver: HarnessDriverKind.make("opencode"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-07-17T00:00:00.000Z",
        version: "1.0.0",
        models: [
          {
            slug: "github/gpt-5",
            name: "GPT-5",
            provider: "GitHub",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [{ name: "review", description: "Review changes" }],
        skills: [
          {
            name: "typescript",
            description: "TypeScript help",
            path: "/skills/typescript/SKILL.md",
            enabled: true,
          },
        ],
      } as const satisfies ServerHarness;
      const refreshedHarness = {
        ...previousHarness,
        status: "error",
        auth: { status: "unknown" },
        checkedAt: "2026-07-17T00:01:00.000Z",
        models: [],
        message: "Failed to refresh OpenCode models.",
      } satisfies ServerHarness;

      assert.deepStrictEqual(
        HarnessRegistry.mergeHarnessSnapshot(previousHarness, refreshedHarness).models,
        [...previousHarness.models],
      );
      assert.deepStrictEqual(
        HarnessRegistry.mergeHarnessSnapshot(previousHarness, refreshedHarness).slashCommands,
        previousHarness.slashCommands,
      );
      assert.deepStrictEqual(
        HarnessRegistry.mergeHarnessSnapshot(previousHarness, refreshedHarness).skills,
        previousHarness.skills,
      );

      const emptyCatalogHarness = {
        ...refreshedHarness,
        status: "warning",
        message: "OpenCode 2 is running, but it did not list any models yet.",
        slashCommands: [],
        skills: [],
      } satisfies ServerHarness;
      const mergedEmptyCatalog = HarnessRegistry.mergeHarnessSnapshot(
        previousHarness,
        emptyCatalogHarness,
      );
      assert.deepStrictEqual(mergedEmptyCatalog.models, [...previousHarness.models]);
      assert.deepStrictEqual(mergedEmptyCatalog.slashCommands, previousHarness.slashCommands);
      assert.deepStrictEqual(mergedEmptyCatalog.skills, previousHarness.skills);
    });

    describe("Pi model inventories", () => {
      const defaultModel = {
        slug: "default",
        name: "Pi default",
        provider: "test",
        isCustom: false,
        capabilities: null,
      } as const;
      const currentModel = {
        slug: "openai/gpt-6.1-sol",
        name: "GPT-6.1-Sol",
        provider: "test",
        isCustom: false,
        capabilities: null,
      } as const;
      const removedModel = {
        slug: "openrouter/google/gemini-2.5-pro",
        name: "Google: Gemini 2.5 Pro",
        provider: "test",
        isCustom: false,
        capabilities: null,
      } as const;
      const customModel = {
        slug: "custom-model",
        name: "Custom model",
        provider: "test",
        isCustom: true,
        capabilities: null,
      } as const;
      const cachedHarness = {
        instanceId: HarnessInstanceId.make("pi-personal"),
        driver: HarnessDriverKind.make("pi"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated", type: "pi" },
        checkedAt: "2026-10-03T00:00:00.000Z",
        version: "1.0.0",
        models: [
          defaultModel,
          currentModel,
          removedModel,
          { ...customModel, slug: "removed-custom" },
        ],
        slashCommands: [],
        skills: [],
      } satisfies ServerHarness;
      const pendingHarness = {
        ...cachedHarness,
        status: "warning",
        version: null,
        auth: { status: "unknown" },
        models: [defaultModel, customModel],
      } satisfies ServerHarness;
      const failedHarness = {
        ...pendingHarness,
        checkedAt: "2026-10-03T00:02:00.000Z",
        status: "ready",
        version: "1.0.0",
        message: "Pi is available, but X Code could not refresh its models and commands.",
      } satisfies ServerHarness;

      it("retains Pi inventories during incomplete probes without restoring removed custom models", () => {
        const incompleteHarnesses = [
          pendingHarness,
          { ...pendingHarness, installed: false },
          failedHarness,
          { ...failedHarness, status: "error" },
        ] satisfies ReadonlyArray<ServerHarness>;

        for (const harness of incompleteHarnesses) {
          assert.deepStrictEqual(
            HarnessRegistry.mergeHarnessSnapshot(cachedHarness, harness).models,
            [defaultModel, customModel, currentModel, removedModel],
          );
        }
      });
    });

    it.effect.each([
      "replay",
      "in-flight missing",
      "in-flight installed",
      "installed error",
    ] as const)("recovers a copied driver environment after late PATH (%s)", (mode) =>
      Effect.gen(function* () {
        // "installed error": the CLI is found on the early PATH but its check fails until the late
        // PATH. Installed instances may hold live sessions, so it must not be rebuilt.
        const failsEarly = mode === "installed error";
        const replay = mode === "replay" || failsEarly;
        const host = { PATH: "/early/bin", XCODEAPP_CODEX_LAUNCH_ARGS: "hidden" };
        const environment = harnessHostEnvironment(
          { organization: "PATH test", lockedSettings: [] },
          host,
        );
        const updates = yield* DesktopTelemetryReceiver.makeDesktopShellEnvironmentUpdates(
          host,
          "linux",
        );
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const finished = yield* Deferred.make<void>();
        const paths: Array<string | undefined> = [];
        let first = true;
        const driverKind = HarnessDriverKind.make("pi");
        const instanceId = HarnessInstanceId.make("late-path");
        const driver: AnyHarnessDriver = {
          driverKind,
          metadata: { displayName: "PATH fixture" },
          configSchema: Schema.Unknown,
          defaultConfig: () => ({}),
          create: (input) =>
            Effect.gen(function* () {
              const copied = { ...environment };
              paths.push(copied.PATH);
              const late = copied.PATH?.includes("/late/bin") === true;
              const installed = mode === "in-flight installed" || failsEarly || late;
              const ready = failsEarly ? late : installed;
              const snapshot: ServerHarness = {
                instanceId,
                driver: driverKind,
                enabled: true,
                installed: false,
                status: "warning",
                auth: { status: "unknown" },
                version: null,
                checkedAt: "2026-10-03T00:00:00.000Z",
                models: [],
                slashCommands: [],
                skills: [],
              };
              const current = yield* Ref.make(snapshot);
              return {
                instanceId: input.instanceId,
                driverKind,
                enabled: true,
                displayName: undefined,
                continuationIdentity: { driverKind, continuationKey: `${driverKind}:late-path` },
                snapshot: {
                  resolveMaintenance: () =>
                    Effect.succeed(
                      makeManualOnlyHarnessMaintenanceCapabilities({
                        harness: driverKind,
                        packageName: null,
                      }),
                    ),
                  getSnapshot: Ref.get(current),
                  refresh: Effect.gen(function* () {
                    if (first && !replay) {
                      first = false;
                      yield* Deferred.succeed(entered, undefined);
                      yield* Deferred.await(release);
                    }
                    const checked = {
                      ...snapshot,
                      installed,
                      status: ready ? ("ready" as const) : ("error" as const),
                      ...(ready
                        ? {}
                        : {
                            message: "Provider probe failed: transport failed.",
                          }),
                    };
                    yield* Ref.set(current, checked);
                    return checked;
                  }),
                  streamChanges: Stream.empty,
                  applyUsageLimits: () => Effect.void,
                },
                orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
                textGeneration: {} as HarnessInstance["textGeneration"],
              } satisfies HarnessInstance;
            }),
        };
        const built = yield* HarnessInstanceRegistry.makeHarnessInstanceRegistry({
          drivers: [driver],
          configMap: { [instanceId]: { driver: driverKind, enabled: true } },
        }).pipe(
          Effect.provide(
            SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
          ),
        );
        yield* Effect.gen(function* () {
          const registry = yield* HarnessRegistry.HarnessRegistry;
          const running = replay ? undefined : yield* registry.refresh().pipe(Effect.forkScoped);
          if (running) yield* Deferred.await(entered);
          yield* updates.apply({
            version: 1,
            type: "shellEnvironment",
            platform: "linux",
            discovered: true,
            environment: { PATH: "/early/bin:/late/bin" },
          });
          expect(paths).toEqual(["/early/bin"]);
          if (replay) {
            yield* Layer.build(
              HarnessHostPathWatcher.layer.pipe(
                Layer.provide(
                  DesktopTelemetryReceiver.layerTest({ pathChanges: updates.pathChanges }),
                ),
                Layer.provide(
                  Layer.succeed(HarnessRegistry.HarnessRegistry, {
                    ...registry,
                    rebuildMissingAndRefresh: registry.rebuildMissingAndRefresh.pipe(
                      Effect.tap(() => Deferred.succeed(finished, undefined)),
                    ),
                  }),
                ),
              ),
            );
          } else {
            yield* registry.rebuildMissingAndRefresh.pipe(
              Effect.tap(() => Deferred.succeed(finished, undefined)),
              Effect.forkScoped({ startImmediately: true }),
            );
            expect(paths).toEqual(["/early/bin"]);
          }
          yield* Deferred.succeed(release, undefined);
          if (running) yield* Fiber.join(running);
          yield* Deferred.await(finished);
          expect(
            (yield* registry.getHarnesses).find((row) => row.instanceId === instanceId)?.installed,
          ).toBe(true);
          expect(paths).toEqual(
            mode === "in-flight installed" || mode === "installed error"
              ? ["/early/bin"]
              : ["/early/bin", "/early/bin:/late/bin"],
          );
        }).pipe(
          Effect.provide(
            HarnessRegistry.layer.pipe(
              Layer.provide(
                Layer.succeed(HarnessInstanceRegistry.HarnessInstanceRegistry, built.registry),
              ),
              Layer.provide(
                Layer.succeed(
                  HarnessInstanceRegistryMutator.HarnessInstanceRegistryMutator,
                  built.mutator,
                ),
              ),
            ),
          ),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "xcode-late-path-" }).pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    );

    describe("Codex model inventories", () => {
      const cachedHarness = {
        instanceId: HarnessInstanceId.make("codex-personal"),
        driver: HarnessDriverKind.make("codex"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-09-04T19:00:00.000Z",
        version: "0.153.3",
        models: ["vega-alpha", "joule-alpha", "kindle-alpha", "ultima-alpha", "solstice-alpha"].map(
          (slug) => ({ slug, name: slug, provider: "test", isCustom: false, capabilities: null }),
        ),
        slashCommands: [],
        skills: [],
      } satisfies ServerHarness;
      const customModel = {
        slug: "custom-model",
        name: "Custom model",
        provider: "test",
        isCustom: true,
        capabilities: null,
      } as const;
      const refreshedHarness = {
        ...cachedHarness,
        checkedAt: "2026-09-04T19:01:00.000Z",
        models: [
          {
            slug: "gpt-6-astra",
            name: "GPT 6 Astra",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
          cachedHarness.models[0]!,
          customModel,
        ],
      } satisfies ServerHarness;
      const pendingHarness = {
        ...cachedHarness,
        status: "warning",
        installed: false,
        auth: { status: "unknown" },
        models: [customModel],
      } satisfies ServerHarness;
      const failedHarness = {
        ...pendingHarness,
        checkedAt: "2026-09-04T19:02:00.000Z",
        status: "error",
        installed: true,
      } satisfies ServerHarness;

      it.effect("persists removals across failed refreshes and registry restarts", () =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveHarnessStatusCachePath({
            cacheDir: config.harnessStatusCacheDir,
            instanceId: cachedHarness.instanceId,
          });
          yield* writeHarnessStatusCache({ filePath, harness: cachedHarness });
          const nextHarness = yield* Ref.make<ServerHarness>(refreshedHarness);
          const currentHarness = yield* Ref.make<ServerHarness>(pendingHarness);
          const instance = {
            instanceId: cachedHarness.instanceId,
            driverKind: cachedHarness.driver,
            continuationIdentity: {
              driverKind: cachedHarness.driver,
              continuationKey: "codex:instance:codex-personal",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyHarnessMaintenanceCapabilities({
                    harness: cachedHarness.driver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Ref.get(currentHarness),
              isAwaitingFirstCheck: Ref.get(currentHarness).pipe(
                Effect.map((harness) => harness === pendingHarness),
              ),
              refresh: Ref.get(nextHarness).pipe(
                Effect.tap((harness) => Ref.set(currentHarness, harness)),
              ),
              streamChanges: Stream.empty,
              applyUsageLimits: () => Effect.void,
            },
            orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
            textGeneration: {} as HarnessInstance["textGeneration"],
          } satisfies HarnessInstance;
          const layerInstanceRegistry = Layer.succeed(
            HarnessInstanceRegistry.HarnessInstanceRegistry,
            {
              getInstance: (id) =>
                Effect.succeed(id === instance.instanceId ? instance : undefined),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
            },
          );
          const retainedModels = [
            customModel,
            ...refreshedHarness.models.filter((model) => !model.isCustom),
          ];

          for (const restarted of [false, true]) {
            yield* Ref.set(currentHarness, pendingHarness);
            yield* Effect.gen(function* () {
              const registry = yield* HarnessRegistry.HarnessRegistry;
              const expectedModels = restarted
                ? retainedModels
                : [customModel, ...cachedHarness.models];
              assert.deepStrictEqual((yield* registry.getHarnesses)[0]?.models, expectedModels);
              if (!restarted) {
                const probeFields = ({ status, installed, auth, version }: ServerHarness) => ({
                  status,
                  installed,
                  auth,
                  version,
                });
                // Boot reads the probe state from the cache, not the pending snapshot, and never persists the pending one.
                assert.deepStrictEqual(
                  probeFields((yield* registry.getHarnesses)[0]!),
                  probeFields(cachedHarness),
                );
                assert.deepStrictEqual(
                  probeFields((yield* readHarnessStatusCache(filePath))!),
                  probeFields(cachedHarness),
                );
              }

              yield* registry.refreshInstance(instance.instanceId);
              assert.deepStrictEqual(
                (yield* readHarnessStatusCache(filePath))?.models,
                restarted ? retainedModels : refreshedHarness.models,
              );

              yield* Ref.set(nextHarness, failedHarness);
              const afterFailure = yield* registry.refreshInstance(instance.instanceId);
              assert.deepStrictEqual(afterFailure[0]?.models, retainedModels);
              assert.deepStrictEqual(
                (yield* readHarnessStatusCache(filePath))?.models,
                retainedModels,
              );
            }).pipe(
              Effect.provide(
                HarnessRegistry.layer.pipe(
                  Layer.provide(layerInstanceRegistry),
                  Layer.provide(layerUnusedMutator),
                ),
              ),
              Effect.scoped,
            );
          }
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "xcode-codex-retired-model-cache-",
            }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
          ),
        ),
      );
      it.effect("keeps a check that finished before boot over the cached status", () =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveHarnessStatusCachePath({
            cacheDir: config.harnessStatusCacheDir,
            instanceId: cachedHarness.instanceId,
          });
          const instance = {
            instanceId: cachedHarness.instanceId,
            driverKind: cachedHarness.driver,
            continuationIdentity: {
              driverKind: cachedHarness.driver,
              continuationKey: "codex:instance:codex-personal",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyHarnessMaintenanceCapabilities({
                    harness: cachedHarness.driver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Effect.succeed(failedHarness),
              isAwaitingFirstCheck: Effect.succeed(false),
              refresh: Effect.succeed(failedHarness),
              streamChanges: Stream.empty,
              applyUsageLimits: () => Effect.void,
            },
            orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
            textGeneration: {} as HarnessInstance["textGeneration"],
          } satisfies HarnessInstance;
          const layerInstanceRegistry = Layer.succeed(
            HarnessInstanceRegistry.HarnessInstanceRegistry,
            {
              getInstance: (id) =>
                Effect.succeed(id === instance.instanceId ? instance : undefined),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
            },
          );

          // First boot has no cache file; the second has a stale ready one.
          for (const hasCache of [false, true]) {
            if (hasCache) {
              yield* writeHarnessStatusCache({
                filePath,
                harness: { ...cachedHarness, status: "ready" },
              });
            }
            yield* Effect.gen(function* () {
              const registry = yield* HarnessRegistry.HarnessRegistry;
              assert.strictEqual((yield* registry.getHarnesses)[0]?.status, failedHarness.status);
              assert.strictEqual(
                (yield* readHarnessStatusCache(filePath))?.status,
                failedHarness.status,
              );
            }).pipe(
              Effect.provide(
                HarnessRegistry.layer.pipe(
                  Layer.provide(layerInstanceRegistry),
                  Layer.provide(layerUnusedMutator),
                ),
              ),
              Effect.scoped,
            );
          }
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "xcode-codex-probed-before-boot-",
            }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
          ),
        ),
      );
    });

    describe("Antigravity model inventories", () => {
      const previousHarness = {
        instanceId: HarnessInstanceId.make("antigravity-personal"),
        driver: HarnessDriverKind.make("antigravity"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-09-02T00:00:00.000Z",
        version: "0.1.3",
        models: [
          {
            slug: "gemini-3.1-pro-high",
            name: "Gemini 3.1 Pro High",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "gemini-3-flash",
            name: "Gemini 3 Flash",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerHarness;

      it("clears models after sign-out, disable, uninstall, or an empty successful refresh", () => {
        const emptyHarness = {
          ...previousHarness,
          checkedAt: "2026-09-02T00:01:00.000Z",
          models: [],
        } satisfies ServerHarness;
        const clearedHarnesses = [
          { ...emptyHarness, status: "warning", auth: { status: "unauthenticated" } },
          { ...emptyHarness, status: "error", auth: { status: "unauthenticated" } },
          { ...emptyHarness, status: "disabled", enabled: false },
          { ...emptyHarness, status: "error", enabled: false },
          { ...emptyHarness, status: "error", installed: false, auth: { status: "unknown" } },
          emptyHarness,
        ] satisfies ReadonlyArray<ServerHarness>;

        for (const harness of clearedHarnesses) {
          const afterRemoval = HarnessRegistry.mergeHarnessSnapshot(previousHarness, harness);
          assert.deepStrictEqual(afterRemoval.models, []);

          const afterFailure = HarnessRegistry.mergeHarnessSnapshot(afterRemoval, {
            ...emptyHarness,
            status: "error",
            auth: { status: "unknown" },
          });
          assert.deepStrictEqual(afterFailure.models, []);
        }
      });
    });

    describe("Antigravity saved account", () => {
      const signedIn = {
        instanceId: HarnessInstanceId.make("antigravity-personal"),
        driver: HarnessDriverKind.make("antigravity"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
        checkedAt: "2026-09-05T00:00:00.000Z",
        version: "1.5.12",
        models: [
          {
            slug: "gemini-3.7-flash-high",
            name: "Gemini 3.7 Flash",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [{ name: "plan" }],
        skills: [],
      } as const satisfies ServerHarness;
      const uncheckedMessage =
        "Antigravity is installed. Google account access is not checked yet.";
      const restartProbe = {
        ...signedIn,
        status: "warning",
        auth: { status: "unknown" },
        checkedAt: "2026-09-05T00:01:00.000Z",
        message: uncheckedMessage,
        models: [],
      } as const satisfies ServerHarness;

      it("keeps the saved Google account through restart health checks", () => {
        const merged = HarnessRegistry.mergeHarnessSnapshot(signedIn, restartProbe);
        const { message: _uncheckedMessage, ...probeWithoutMessage } = restartProbe;
        assert.deepStrictEqual(merged, {
          ...probeWithoutMessage,
          status: "ready",
          auth: signedIn.auth,
          models: signedIn.models,
        });
        assert.equal("message" in merged, false);
        assert.deepStrictEqual(HarnessRegistry.mergeHarnessSnapshot(merged, restartProbe), merged);
      });
    });

    it("fills missing capabilities from the previous provider snapshot", () => {
      const previousHarness = {
        instanceId: HarnessInstanceId.make("cursor"),
        driver: HarnessDriverKind.make("cursor"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-04-14T00:00:00.000Z",
        version: "2026.04.09-f2b0fcd",
        models: [
          {
            slug: "claude-opus-4-6",
            name: "Opus 4.6",
            provider: "test",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                selectDescriptor("reasoning", "Reasoning", [
                  { id: "high", label: "High", isDefault: true },
                ]),
                booleanDescriptor("fastMode", "Fast Mode"),
                booleanDescriptor("thinking", "Thinking"),
              ],
            }),
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerHarness;
      const refreshedHarness = {
        ...previousHarness,
        checkedAt: "2026-04-14T00:01:00.000Z",
        models: [
          {
            slug: "claude-opus-4-6",
            name: "Opus 4.6",
            provider: "test",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [],
            }),
          },
        ],
      } satisfies ServerHarness;

      assert.deepStrictEqual(
        HarnessRegistry.mergeHarnessSnapshot(previousHarness, refreshedHarness).models,
        [...previousHarness.models],
      );
    });

    it.effect("invalidates model caches only for an explicit model refresh", () =>
      Effect.gen(function* () {
        const forceRefreshCalls = yield* Ref.make(0);
        const manifest = yield* Ref.make(ModelManifest.BUNDLED_MODEL_MANIFEST);
        const updateEvents = yield* Ref.make<ReadonlyArray<string>>([]);
        const hookFails = yield* Ref.make(false);
        const installerRefreshes = yield* Ref.make(0);
        // The lock is machine-wide, so another run of this test must not share it.
        const installerLockKey = `shared-installer-${process.pid}`;
        const settings = yield* ServerSettingsModule.ServerSettingsService;
        const makeInstance = (name: string) =>
          Effect.gen(function* () {
            const driver = HarnessDriverKind.make("codex");
            const instanceId = HarnessInstanceId.make(name);
            const harness = {
              instanceId,
              driver,
              status: "ready",
              enabled: true,
              installed: true,
              auth: { status: "authenticated" },
              checkedAt: "2026-06-10T00:00:00.000Z",
              version: "1.0.0",
              models: [],
              slashCommands: [],
              skills: [],
            } as const satisfies ServerHarness;
            const snapshotRef = yield* Ref.make<ServerHarness>(harness);
            const invalidations = yield* Ref.make(0);
            const probes = yield* Ref.make(0);
            const maintenanceReads = yield* Ref.make<ReadonlyArray<boolean | "afterUpdate">>([]);
            const usageReads = yield* Ref.make<ReadonlyArray<boolean>>([]);
            const instance = {
              instanceId,
              driverKind: driver,
              continuationIdentity: {
                driverKind: driver,
                continuationKey: `codex:instance:${name}`,
              },
              displayName: undefined,
              enabled: true,
              snapshot: {
                resolveMaintenance: (options) =>
                  Ref.update(maintenanceReads, (reads) => [...reads, options?.fresh === true]).pipe(
                    Effect.as({
                      ...makeManualOnlyHarnessMaintenanceCapabilities({
                        harness: driver,
                        packageName: `${name}-package`,
                      }),
                      // Both instances sit on one installation.
                      refreshLatestVersionSource: {
                        key: "shared-installer",
                        lockKey: installerLockKey,
                        // Counts twice if the refresh does not hold the lock, so an updater could start.
                        run: Ref.update(installerRefreshes, (count) => count + 1).pipe(
                          Effect.andThen(
                            runUnlessUpdating(
                              installerLockKey,
                              Ref.update(installerRefreshes, (count) => count + 1),
                            ),
                          ),
                          Effect.asVoid,
                        ),
                      },
                    }),
                  ),
                getSnapshot: Ref.get(snapshotRef),
                refresh: Ref.update(probes, (count) => count + 1).pipe(
                  Effect.andThen(Ref.get(snapshotRef)),
                ),
                refreshUsage: (options) =>
                  Ref.update(usageReads, (reads) => [...reads, options?.fresh === true]).pipe(
                    Effect.andThen(
                      Ref.update(snapshotRef, (current) => ({
                        ...current,
                        usageLimits: { checkedAt: "2026-06-10T00:05:00.000Z", windows: [] },
                      })),
                    ),
                  ),
                streamChanges: Stream.empty,
                applyUsageLimits: () => Effect.void,
              },
              invalidateCaches: Ref.update(invalidations, (count) => count + 1).pipe(
                Effect.andThen(
                  Ref.update(updateEvents, (events) => [...events, `invalidate:${name}`]),
                ),
              ),
              afterUpdate: Ref.update(maintenanceReads, (reads) => [
                ...reads,
                "afterUpdate" as const,
              ]).pipe(
                Effect.andThen(
                  Ref.update(updateEvents, (events) => [...events, `afterUpdate:${name}`]),
                ),
                Effect.andThen(Ref.get(hookFails)),
                Effect.flatMap((fails) =>
                  fails
                    ? Effect.fail(new HarnessDriverError({ driver, instanceId, detail: "hook" }))
                    : Effect.void,
                ),
              ),
              orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
              textGeneration: {} as HarnessInstance["textGeneration"],
            } satisfies HarnessInstance;
            const takeMaintenanceReads = Ref.getAndSet(maintenanceReads, []);
            const takeUsageReads = Ref.getAndSet(usageReads, []);
            return { instance, invalidations, probes, takeMaintenanceReads, takeUsageReads };
          });
        const first = yield* makeInstance("codex_first");
        const second = yield* makeInstance("codex_second");
        const instances = [first.instance, second.instance];
        const layerInstanceRegistry = Layer.succeed(
          HarnessInstanceRegistry.HarnessInstanceRegistry,
          {
            getInstance: (instanceId) =>
              Effect.succeed(instances.find((instance) => instance.instanceId === instanceId)),
            listInstances: Effect.succeed(instances),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          },
        );
        const layerModelManifest = Layer.succeed(ModelManifest.ModelManifest, {
          current: Ref.get(manifest),
          refresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
          forceRefresh: Ref.update(forceRefreshCalls, (count) => count + 1).pipe(
            Effect.as(ModelManifest.BUNDLED_MODEL_MANIFEST),
          ),
          refreshOnDemand: Ref.get(manifest),
          refreshInBackground: Effect.void,
        });
        const layerLatestVersions = Layer.effect(
          HarnessLatestVersions.HarnessLatestVersions,
          HarnessLatestVersions.make([
            ["codex_first-package", "1.0.0"],
            ["codex_second-package", "1.0.0"],
          ]),
        );
        const readCachedVersion = (key: string, latest = "2.0.0") =>
          HarnessLatestVersions.HarnessLatestVersions.use((latestVersions) =>
            latestVersions.cached(key, Effect.succeed(latest)),
          );

        yield* Effect.gen(function* () {
          const registry = yield* HarnessRegistry.HarnessRegistry;

          yield* registry.refreshInstance(first.instance.instanceId);
          yield* registry.refresh();
          assert.strictEqual(yield* Ref.get(forceRefreshCalls), 0);
          assert.strictEqual(yield* Ref.get(first.invalidations), 0);
          assert.strictEqual(yield* readCachedVersion("codex_first-package"), "1.0.0");
          yield* first.takeMaintenanceReads;

          // With update checks off, an explicit refresh still drops caches but fetches nothing.
          yield* settings.updateSettings({ enableHarnessUpdateChecks: false });
          yield* registry.invalidateModelCaches({ instanceId: first.instance.instanceId });
          assert.strictEqual(yield* Ref.get(installerRefreshes), 0);
          yield* settings.updateSettings({ enableHarnessUpdateChecks: true });
          // The instance refresh that follows resolves installer metadata fresh itself.
          assert.deepStrictEqual(yield* first.takeMaintenanceReads, [false]);
          assert.strictEqual(yield* Ref.get(forceRefreshCalls), 1);
          assert.strictEqual(yield* Ref.get(first.invalidations), 1);
          assert.strictEqual(yield* Ref.get(second.invalidations), 0);
          assert.strictEqual(yield* readCachedVersion("codex_first-package"), "2.0.0");
          assert.strictEqual(yield* readCachedVersion("codex_second-package"), "1.0.0");

          yield* registry.invalidateModelCaches({});
          // Only an explicit refresh fetches installer metadata, once per shared installation.
          assert.strictEqual(yield* Ref.get(installerRefreshes), 1);
          assert.strictEqual(yield* Ref.get(first.invalidations), 2);
          assert.strictEqual(yield* Ref.get(second.invalidations), 1);
          assert.strictEqual(yield* readCachedVersion("codex_second-package"), "2.0.0");
          yield* first.takeMaintenanceReads;

          // Only a cached workspace refresh leaves the fresh resolution to this call.
          const workspace = { instanceId: first.instance.instanceId, cwd: process.cwd() };
          yield* registry.invalidateModelCaches(workspace);
          assert.deepStrictEqual(yield* first.takeMaintenanceReads, [true]);
          yield* registry.invalidateModelCaches({ ...workspace, fresh: true });
          assert.deepStrictEqual(yield* first.takeMaintenanceReads, [false]);

          // An opened model picker probes only when the manifest differs from what the last pass saw.
          const probesBefore = yield* Ref.get(second.probes);
          yield* registry.refreshModelCatalog;
          assert.strictEqual(yield* Ref.get(second.probes), probesBefore);
          assert.strictEqual(yield* readCachedVersion("codex_second-package", "3.0.0"), "2.0.0");
          yield* Ref.set(manifest, {
            ...ModelManifest.BUNDLED_MODEL_MANIFEST,
            updatedAt: "2999-01-01T00:00:00Z",
          });
          yield* registry.refreshModelCatalog;
          yield* registry.refreshModelCatalog;
          assert.strictEqual(yield* Ref.get(second.probes), probesBefore + 1);
          // A changed manifest also rechecks latest CLI versions.
          assert.strictEqual(yield* readCachedVersion("codex_second-package", "3.0.0"), "3.0.0");

          // A limits refresh updates limits directly and skips full probes and maintenance checks.
          const probesBeforeLimits = yield* Ref.get(first.probes);
          yield* first.takeMaintenanceReads;
          yield* registry.refreshUsageLimits();
          assert.strictEqual(yield* Ref.get(first.probes), probesBeforeLimits);
          assert.deepStrictEqual(yield* first.takeMaintenanceReads, []);
          const refreshedFirst = (yield* registry.getHarnesses).find(
            (entry) => entry.instanceId === first.instance.instanceId,
          );
          assert.strictEqual(refreshedFirst?.usageLimits?.checkedAt, "2026-06-10T00:05:00.000Z");
          // Only a user's refresh lets harnesses skip their read interval.
          assert.deepStrictEqual(yield* first.takeUsageReads, [false]);
          yield* registry.refreshUsageLimits(undefined, { fresh: true });
          yield* registry.refreshUsageLimits(second.instance.instanceId, { fresh: true });
          assert.deepStrictEqual(yield* first.takeUsageReads, [true]);
          assert.deepStrictEqual(yield* second.takeUsageReads, [false, true, true]);

          yield* first.takeMaintenanceReads;
          yield* Ref.set(updateEvents, []);
          yield* registry.refreshAfterUpdate(first.instance.driverKind, first.instance.instanceId);
          assert.deepStrictEqual((yield* first.takeMaintenanceReads).slice(0, 2), [
            "afterUpdate",
            true,
          ]);
          assert.notInclude(yield* second.takeMaintenanceReads, "afterUpdate");
          // Instances sharing the replaced service must not cache its old version.
          assert.strictEqual((yield* Ref.get(updateEvents))[0], "afterUpdate:codex_first");

          // A failed hook leaves the probe to report what is running.
          yield* Ref.set(hookFails, true);
          const probesBeforeFailedHook = yield* Ref.get(first.probes);
          const refreshed = yield* registry.refreshAfterUpdate(
            first.instance.driverKind,
            first.instance.instanceId,
          );
          assert.strictEqual(yield* Ref.get(first.probes), probesBeforeFailedHook + 1);
          assert.include(
            refreshed.map((harness) => harness.instanceId),
            first.instance.instanceId,
          );

          // A check during an update leaves the installer alone; the next one refreshes it.
          yield* HarnessLatestVersions.HarnessLatestVersions.use((versions) =>
            versions.invalidate("shared-installer"),
          );
          const refreshesBefore = yield* Ref.get(installerRefreshes);
          yield* runUnlessUpdating(installerLockKey, registry.invalidateModelCaches({}));
          assert.strictEqual(yield* Ref.get(installerRefreshes), refreshesBefore);
          yield* registry.invalidateModelCaches({});
          assert.strictEqual(yield* Ref.get(installerRefreshes), refreshesBefore + 1);
        }).pipe(
          Effect.provide(
            HarnessRegistry.layer.pipe(
              Layer.provideMerge(layerInstanceRegistry),
              Layer.provideMerge(layerModelManifest),
              Layer.provideMerge(layerLatestVersions),
              Layer.provide(layerUnusedMutator),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "xcode-harness-registry-model-cache-",
                }),
              ),
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        );
      }),
    );

    it.effect(
      "a second request for a cwd being scanned gets its result, even if the first leaves",
      () =>
        Effect.gen(function* () {
          const driver = HarnessDriverKind.make("codex");
          const instanceId = HarnessInstanceId.make("codex");
          const harness = {
            instanceId,
            driver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-06-10T00:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerHarness;
          const scanStarted = yield* Deferred.make<void>();
          const releaseScan = yield* Deferred.make<void>();
          const scans = yield* Ref.make(0);
          const instance: HarnessInstance = {
            instanceId,
            driverKind: driver,
            continuationIdentity: { driverKind: driver, continuationKey: "codex:instance:codex" },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyHarnessMaintenanceCapabilities({
                    harness: driver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Effect.succeed(harness),
              refresh: Effect.succeed(harness),
              streamChanges: Stream.empty,
              applyUsageLimits: () => Effect.void,
            },
            snapshotForCwd: () =>
              Ref.update(scans, (count) => count + 1).pipe(
                Effect.andThen(Deferred.succeed(scanStarted, undefined)),
                Effect.andThen(Deferred.await(releaseScan)),
                Effect.as(harness),
              ),
            orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
            textGeneration: {} as HarnessInstance["textGeneration"],
          };
          const layerInstanceRegistry = Layer.succeed(
            HarnessInstanceRegistry.HarnessInstanceRegistry,
            {
              getInstance: (requestedId) =>
                Effect.succeed(requestedId === instanceId ? instance : undefined),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
            },
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            HarnessRegistry.layer.pipe(
              Layer.provide(layerUnusedMutator),
              Layer.provideMerge(layerInstanceRegistry),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "xcode-harness-registry-shared-workspace-scan-",
                }),
              ),
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* HarnessRegistry.HarnessRegistry;
            const refresh = registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
            const first = yield* Effect.forkChild(refresh);
            yield* Deferred.await(scanStarted);
            const second = yield* Effect.forkChild(refresh, { startImmediately: true });
            yield* Fiber.interrupt(first);
            yield* Deferred.succeed(releaseScan, undefined);
            assert.deepStrictEqual(
              (yield* Fiber.join(second))[0]?.workspaceSnapshots?.map((snapshot) => snapshot.cwd),
              ["/workspace"],
            );
            assert.strictEqual(yield* Ref.get(scans), 1);
          }).pipe(Effect.provide(runtimeServices));
        }),
    );

    // A login shell stand-in that prints the capture with one more PATH entry, as a profile edited
    // after launch would.
    const withLateLoginShell = <A, E, R>(effect: (shell: string) => Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xcode-login-shell-" });
        const shell = `${dir}/sh`;
        yield* fs.writeFileString(
          shell,
          '#!/bin/sh\nPATH=/opt/late:/usr/bin exec /bin/sh -c "$2"\n',
        );
        yield* fs.chmod(shell, 0o755);
        return yield* effect(shell);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

    it.effect.each([
      {
        name: "Windows PATH",
        platform: "win32" as const,
        path: "C:\\Windows",
        expectedPath: "C:\\Windows;C:\\Tools",
      },
      {
        name: "login-shell PATH",
        platform: "linux" as const,
        path: "/usr/bin",
        expectedPath: "/opt/late:/usr/bin",
      },
    ])("rebuilds only instances missing their CLI when a refresh finds a new $name", (host) =>
      withLateLoginShell((shell) => {
        const env: NodeJS.ProcessEnv = { PATH: host.path, SHELL: shell };
        return Effect.gen(function* () {
          const driver = HarnessDriverKind.make("codex");
          const makeInstance = (id: string, installed: boolean): HarnessInstance => {
            const instanceId = HarnessInstanceId.make(id);
            const harness = {
              instanceId,
              driver,
              status: installed ? "ready" : "error",
              enabled: true,
              installed,
              auth: { status: "unknown" },
              checkedAt: "1970-01-01T00:00:00.000Z",
              version: null,
              models: [],
              slashCommands: [],
              skills: [],
            } as const satisfies ServerHarness;
            return {
              instanceId,
              driverKind: driver,
              continuationIdentity: { driverKind: driver, continuationKey: `codex:${id}` },
              displayName: undefined,
              enabled: true,
              snapshot: {
                resolveMaintenance: () =>
                  Effect.succeed(
                    makeManualOnlyHarnessMaintenanceCapabilities({
                      harness: driver,
                      packageName: null,
                    }),
                  ),
                getSnapshot: Effect.succeed(harness),
                refresh: Effect.succeed(harness),
                streamChanges: Stream.empty,
                applyUsageLimits: () => Effect.void,
              },
              orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
              textGeneration: {} as HarnessInstance["textGeneration"],
            };
          };
          const instances = [makeInstance("present", true), makeInstance("missing", false)];
          const rebuilt: Array<ReadonlyArray<HarnessInstanceId>> = [];
          const changes = yield* PubSub.unbounded<void>();
          const registry = yield* HarnessRegistry.HarnessRegistry.pipe(
            Effect.provide(
              HarnessRegistry.layer.pipe(
                Layer.provide(
                  Layer.succeed(
                    HarnessInstanceRegistryMutator.HarnessInstanceRegistryMutator,
                    HarnessInstanceRegistryMutator.HarnessInstanceRegistryMutator.of({
                      reconcile: () => Effect.void,
                      reloadSecrets: () => Effect.void,
                      rebuild: (ids) => Effect.sync(() => void rebuilt.push(ids)),
                      applySecret: () => Effect.succeed([]),
                    }),
                  ),
                ),
                Layer.provideMerge(
                  Layer.succeed(HarnessInstanceRegistry.HarnessInstanceRegistry, {
                    getInstance: (id) => Effect.succeed(instances.find((i) => i.instanceId === id)),
                    listInstances: Effect.succeed(instances),
                    listUnavailable: Effect.succeed([]),
                    streamChanges: Stream.fromPubSub(changes),
                    subscribeChanges: PubSub.subscribe(changes),
                  }),
                ),
                Layer.provideMerge(
                  ServerConfig.layerTest(process.cwd(), {
                    prefix: "xcode-harness-registry-path-",
                  }),
                ),
                Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              ),
            ),
          );

          yield* registry.refresh();

          assert.strictEqual(env.PATH, host.expectedPath);
          assert.deepStrictEqual(rebuilt, [[HarnessInstanceId.make("missing")]]);
        }).pipe(
          Effect.provideService(HostProcess.Platform, host.platform),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provideService(WindowsShellEnvironment, () =>
            Effect.succeed({ PATH: "C:\\Windows;C:\\Tools" }),
          ),
        );
      }),
    );

    it.effect("scans a cwd whose folder came back while its fallback scan was running", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        const instanceId = h.first.instance.instanceId;
        const fallback = yield* h.registry
          .refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace", scanCwd: "/project" })
          .pipe(Effect.forkChild);
        const completeFallback = yield* h.nextScan("/project");
        const direct = yield* h
          .refresh("/workspace")
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* completeFallback("project");
        yield* Fiber.join(fallback);
        // A request that settles for the fallback returns here without scanning.
        const completeDirect = yield* Effect.raceFirst(
          h.nextScan("/workspace"),
          Fiber.join(direct).pipe(Effect.andThen(Effect.die("answered from the project scan"))),
        );
        yield* completeDirect("worktree");
        assert.deepEqual(
          (yield* Fiber.join(direct))[0]?.workspaceSnapshots
            ?.find((snapshot) => snapshot.cwd === "/workspace")
            ?.skills.map((skill) => skill.name),
          ["worktree"],
        );
      }),
    );

    it.effect(
      "skips the scan of a provider without workspace models for a models-only lookup",
      () =>
        Effect.gen(function* () {
          const h = yield* makeWorkspaceRescanHarness;
          const instanceId = h.first.instance.instanceId;
          yield* h.registry.refreshWorkspaceSnapshot({
            instanceId,
            cwd: "/workspace",
            modelsOnly: true,
          });
          assert.equal(yield* Queue.size(h.scans), 0);
          assert.isUndefined(yield* h.skillsOf("/workspace"));
        }),
    );

    it.effect("publishes a usage access answer for an instance the registry kept live", () =>
      Effect.gen(function* () {
        const driverKind = HarnessDriverKind.make("pi");
        const instanceId = HarnessInstanceId.make("usage-access");
        // Like a driver that already asked for access, it has nothing new to publish.
        const snapshot = {
          instanceId,
          driver: driverKind,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-10-03T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: "2026-10-03T00:00:00.000Z",
            windows: [],
            needsUsageAccess: true,
          },
        } as const satisfies ServerHarness;
        const driver: AnyHarnessDriver = {
          driverKind,
          metadata: { displayName: "Usage access fixture" },
          configSchema: Schema.Unknown,
          defaultConfig: () => ({}),
          create: () =>
            Effect.succeed({
              instanceId,
              driverKind,
              enabled: true,
              displayName: undefined,
              continuationIdentity: { driverKind, continuationKey: `${driverKind}:usage-access` },
              snapshot: {
                resolveMaintenance: () =>
                  Effect.succeed(
                    makeManualOnlyHarnessMaintenanceCapabilities({
                      harness: driverKind,
                      packageName: null,
                    }),
                  ),
                getSnapshot: Effect.succeed(snapshot),
                refresh: Effect.succeed(snapshot),
                streamChanges: Stream.empty,
                applyUsageLimits: () => Effect.void,
              },
              orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
              textGeneration: {} as HarnessInstance["textGeneration"],
            } satisfies HarnessInstance),
        };
        const entry = { driver: driverKind, enabled: true };
        const built = yield* HarnessInstanceRegistry.makeHarnessInstanceRegistry({
          drivers: [driver],
          configMap: { [instanceId]: entry },
        }).pipe(
          Effect.provide(
            SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
          ),
        );
        yield* Effect.gen(function* () {
          const registry = yield* HarnessRegistry.HarnessRegistry;
          const [unanswered] = yield* registry.getHarnesses;
          expect(unanswered?.usageLimits).toEqual(snapshot.usageLimits);
          const answer = Effect.fnUntraced(function* (
            usageAccess: "allowed" | "denied",
            denied: true | undefined,
          ) {
            const published = yield* registry.streamChanges.pipe(
              Stream.filter(([row]) => row?.usageLimits?.usageAccessDenied === denied),
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );
            yield* built.mutator.reconcile({ [instanceId]: { ...entry, usageAccess } });
            yield* Fiber.join(published);
          });
          yield* answer("denied", true);
          yield* answer("allowed", undefined);
        }).pipe(
          Effect.provide(
            HarnessRegistry.layer.pipe(
              Layer.provide(
                Layer.succeed(HarnessInstanceRegistry.HarnessInstanceRegistry, built.registry),
              ),
              Layer.provide(
                Layer.succeed(
                  HarnessInstanceRegistryMutator.HarnessInstanceRegistryMutator,
                  built.mutator,
                ),
              ),
            ),
          ),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "xcode-usage-access-" }).pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    );

    it.effect("rescans a requested cwd whose snapshot is still current", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* h.seed("/workspace");
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["initial"]);
        yield* Queue.offer(h.first.rescans, "/workspace");
        const complete = yield* h.nextScan("/workspace");
        yield* complete("hook");
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["hook"]);
        // Clients that fetched the old skills are told to fetch again.
        const scannedAt = (yield* h.registry.getHarnesses)[0]?.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === "/workspace",
        )?.checkedAt;
        assert.isString(scannedAt);
        assert.equal(yield* h.rescannedAtOf, scannedAt);
      }),
    );

    it.effect("rescans a current cwd when X Code changed its workspace", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* h.seed("/workspace");
        yield* h.registry.rescanWorkspace("/workspace");
        const complete = yield* h.nextScan("/workspace");
        yield* complete("linked");
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["linked"]);
        assert.isString(yield* h.rescannedAtOf);
      }),
    );

    it.effect("scans scanCwd for a missing cwd, then the cwd once its folder is back", () =>
      Effect.gen(function* () {
        const driver = HarnessDriverKind.make("codex");
        const instanceId = HarnessInstanceId.make("codex");
        const harness = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerHarness;
        const scannedDirectories = yield* Ref.make<ReadonlyArray<string>>([]);
        const instance: HarnessInstance = {
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: "codex:instance:codex" },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyHarnessMaintenanceCapabilities({
                  harness: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(harness),
            refresh: Effect.succeed(harness),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          snapshotForCwd: (directory) =>
            Ref.update(scannedDirectories, (directories) => [...directories, directory]).pipe(
              Effect.as({
                ...harness,
                skills: [{ name: "finalize", path: `${directory}/finalize`, enabled: true }],
              }),
            ),
          orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
          textGeneration: {} as HarnessInstance["textGeneration"],
        };
        const layerInstanceRegistry = Layer.succeed(
          HarnessInstanceRegistry.HarnessInstanceRegistry,
          {
            getInstance: (requestedId) =>
              Effect.succeed(requestedId === instanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          HarnessRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "xcode-harness-registry-scan-cwd-",
              }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* HarnessRegistry.HarnessRegistry;
          const harnesses = yield* registry.refreshWorkspaceSnapshot({
            instanceId,
            cwd: "/worktree",
            scanCwd: "/project",
          });
          assert.deepStrictEqual(yield* Ref.get(scannedDirectories), ["/project"]);
          assert.deepStrictEqual(
            harnesses[0]?.workspaceSnapshots
              ?.find((snapshot) => snapshot.cwd === "/worktree")
              ?.skills?.map((skill) => skill.path),
            ["/project/finalize"],
          );

          // Still missing: the cached fallback answers.
          yield* registry.refreshWorkspaceSnapshot({
            instanceId,
            cwd: "/worktree",
            scanCwd: "/project",
          });
          assert.deepStrictEqual(yield* Ref.get(scannedDirectories), ["/project"]);

          const restored = (yield* registry.refreshWorkspaceSnapshot({
            instanceId,
            cwd: "/worktree",
            scanCwd: "/worktree",
          }))[0]?.workspaceSnapshots?.find((snapshot) => snapshot.cwd === "/worktree");
          assert.deepStrictEqual(yield* Ref.get(scannedDirectories), ["/project", "/worktree"]);
          assert.deepStrictEqual(
            restored?.skills.map((skill) => skill.path),
            ["/worktree/finalize"],
          );
          assert.isUndefined(restored?.fallbackCwd);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("shares one in-flight pass between concurrent untargeted refreshes", () =>
      Effect.gen(function* () {
        const driver = HarnessDriverKind.make("codex");
        const instanceId = HarnessInstanceId.make("codex");
        const harness = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerHarness;
        const refreshCalls = yield* Ref.make(0);
        const latestSnapshot = yield* Ref.make<ServerHarness>(harness);
        const probeStarted = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const stalePassStarted = yield* Deferred.make<void>();
        const releaseStalePass = yield* Deferred.make<void>();
        const instances = [
          {
            instanceId,
            driverKind: driver,
            continuationIdentity: { driverKind: driver, continuationKey: "codex:instance:codex" },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyHarnessMaintenanceCapabilities({
                    harness: driver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Ref.get(latestSnapshot),
              refresh: Effect.gen(function* () {
                const call = yield* Ref.updateAndGet(refreshCalls, (count) => count + 1);
                if (call === 1) {
                  yield* Deferred.succeed(probeStarted, undefined);
                  yield* Deferred.await(releaseProbe);
                } else if (call === 3) {
                  yield* Deferred.succeed(stalePassStarted, undefined);
                  yield* Deferred.await(releaseStalePass);
                }
                const next = { ...harness, version: `1.0.${call}` };
                yield* Ref.set(latestSnapshot, next);
                return next;
              }),
              streamChanges: Stream.empty,
              applyUsageLimits: () => Effect.void,
            },
            orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
            textGeneration: {} as HarnessInstance["textGeneration"],
          },
        ] satisfies ReadonlyArray<HarnessInstance>;
        const instanceRegistryLayer = Layer.succeed(
          HarnessInstanceRegistry.HarnessInstanceRegistry,
          {
            getInstance: (requestedId) =>
              Effect.succeed(instances.find((instance) => instance.instanceId === requestedId)),
            listInstances: Effect.succeed(instances),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          },
        );
        const layerModelManifest = Layer.succeed(ModelManifest.ModelManifest, {
          current: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
          refresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
          forceRefresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
          refreshOnDemand: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
          refreshInBackground: Effect.void,
        });
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          HarnessRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provide(layerModelManifest),
            Layer.provideMerge(instanceRegistryLayer),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "xcode-harness-registry-shared-refresh-",
              }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* HarnessRegistry.HarnessRegistry;
          const first = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Deferred.await(probeStarted);
          const second = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(refreshCalls), 1);
          yield* Deferred.succeed(releaseProbe, undefined);
          expect(yield* Fiber.join(first)).toEqual([
            expect.objectContaining({ ...harness, version: "1.0.1" }),
          ]);
          expect(yield* Fiber.join(second)).toEqual([
            expect.objectContaining({ ...harness, version: "1.0.1" }),
          ]);
          assert.strictEqual(yield* Ref.get(refreshCalls), 1);

          yield* registry.refresh();
          assert.strictEqual(yield* Ref.get(refreshCalls), 2);

          // A refresh requested after `invalidateModelCaches` must not return a pass started before invalidation.
          const preInvalidation = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Deferred.await(stalePassStarted);
          yield* registry.invalidateModelCaches({});
          const postInvalidation = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(refreshCalls), 3);

          yield* Deferred.succeed(releaseStalePass, undefined);
          expect(yield* Fiber.join(preInvalidation)).toEqual([
            expect.objectContaining({ ...harness, version: "1.0.3" }),
          ]);
          expect(yield* Fiber.join(postInvalidation)).toEqual([
            expect.objectContaining({ ...harness, version: "1.0.4" }),
          ]);
          assert.strictEqual(yield* Ref.get(refreshCalls), 4);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect(
      "keeps a post-update refresh snapshot when an older streamed snapshot is queued behind a slow cache write",
      () =>
        Effect.gen(function* () {
          const driver = HarnessDriverKind.make("antigravity");
          const instanceId = HarnessInstanceId.make("antigravity");
          const make = (version: string, second: number): ServerHarness => ({
            instanceId,
            driver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: `2026-06-10T00:00:0${second}.000Z`,
            version,
            models: [],
            slashCommands: [],
            skills: [],
          });
          const snapshotRef = yield* Ref.make<ServerHarness>(make("1.6.2", 0));
          const changes = yield* PubSub.unbounded<ServerHarness>();
          const publish = (harness: ServerHarness) =>
            Ref.set(snapshotRef, harness).pipe(Effect.andThen(PubSub.publish(changes, harness)));
          const instance = {
            instanceId,
            driverKind: driver,
            continuationIdentity: { driverKind: driver, continuationKey: "antigravity" },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyHarnessMaintenanceCapabilities({
                    harness: driver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Ref.get(snapshotRef),
              refresh: Effect.suspend(() => {
                const fresh = make("1.6.3", 3);
                return publish(fresh).pipe(Effect.as(fresh));
              }),
              streamChanges: Stream.fromPubSub(changes),
              applyUsageLimits: () => Effect.void,
            },
            orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
            textGeneration: {} as HarnessInstance["textGeneration"],
          } satisfies HarnessInstance;

          const gated = yield* Ref.make(false);
          const writes = yield* Queue.unbounded<Deferred.Deferred<void>>();
          const layerSlowDisk = Layer.effect(
            FileSystem.FileSystem,
            Effect.map(FileSystem.FileSystem, (fs) => ({
              ...fs,
              makeTempDirectory: (
                ...args: Parameters<FileSystem.FileSystem["makeTempDirectory"]>
              ) =>
                Effect.gen(function* () {
                  if (yield* Ref.get(gated)) {
                    const release = yield* Deferred.make<void>();
                    yield* Queue.offer(writes, release);
                    yield* Deferred.await(release);
                  }
                  return yield* fs.makeTempDirectory(...args);
                }),
            })),
          ).pipe(Layer.provide(NodeServices.layer));

          const lookupsUntilHold = yield* Ref.make(Infinity);
          const staleDrained = yield* Deferred.make<void>();
          yield* Effect.gen(function* () {
            const registry = yield* HarnessRegistry.HarnessRegistry;
            assert.strictEqual((yield* registry.getHarnesses)[0]?.version, "1.6.2");
            yield* Ref.set(gated, true);
            yield* publish(make("1.6.2", 1));
            const streamWrite = yield* Queue.take(writes);
            yield* publish({
              ...make("1.6.2", 2),
              versionAdvisory: {
                status: "current",
                currentVersion: "1.6.2",
                latestVersion: "1.6.2",
                updateCommand: null,
                canUpdate: true,
                checkedAt: "2026-06-10T00:00:02.000Z",
                message: null,
              },
            });

            const update = yield* registry
              .refreshAfterUpdate(driver, instanceId)
              .pipe(Effect.forkChild);
            const probeWrite = yield* Queue.take(writes);
            assert.strictEqual((yield* registry.getHarnesses)[0]?.version, "1.6.3");
            const failedUpdate = {
              status: "failed",
              startedAt: "2026-06-10T00:00:03.000Z",
              finishedAt: "2026-06-10T00:00:04.000Z",
              message: "update failed",
              output: null,
            } satisfies ServerHarnessUpdateState;
            yield* registry.setHarnessMaintenanceActionState({
              instanceIds: [instanceId],
              action: "update",
              state: failedUpdate,
            });

            // The older cache write finishes last, then the queued stale snapshot is handled.
            yield* Ref.set(gated, false);
            yield* Deferred.succeed(probeWrite, undefined);
            assert.strictEqual((yield* Fiber.join(update))[0]?.version, "1.6.3");
            // Only the stream looks the instance up from here: the stale entry, then the probe's.
            yield* Ref.set(lookupsUntilHold, 2);
            yield* Deferred.succeed(streamWrite, undefined);
            yield* Deferred.await(staleDrained);
            const finalHarness = (yield* registry.getHarnesses)[0];
            assert.strictEqual(finalHarness?.version, "1.6.3");
            // The dropped snapshot says "current", which would otherwise clear the failure.
            assert.deepStrictEqual(finalHarness?.updateState, failedUpdate);
            const { harnessStatusCacheDir } = yield* ServerConfig.ServerConfig;
            const cached = yield* readHarnessStatusCache(
              yield* resolveHarnessStatusCachePath({
                cacheDir: harnessStatusCacheDir,
                instanceId,
              }),
            );
            assert.strictEqual(cached?.version, "1.6.3");
          }).pipe(
            Effect.provide(
              HarnessRegistry.layer.pipe(
                Layer.provide(layerUnusedMutator),
                Layer.provideMerge(
                  Layer.succeed(HarnessInstanceRegistry.HarnessInstanceRegistry, {
                    getInstance: (id) =>
                      Effect.gen(function* () {
                        if (id !== instanceId) return undefined;
                        // Hold the streamed probe, or it would repair an overwritten version.
                        if ((yield* Ref.updateAndGet(lookupsUntilHold, (n) => n - 1)) === 0) {
                          yield* Deferred.succeed(staleDrained, undefined);
                          return yield* Effect.never;
                        }
                        return instance;
                      }),
                    listInstances: Effect.succeed([instance]),
                    listUnavailable: Effect.succeed([]),
                    streamChanges: Stream.empty,
                    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
                  }),
                ),
                Layer.provideMerge(
                  ServerConfig.layerTest(process.cwd(), { prefix: "xcode-stale-snapshot-" }),
                ),
                Layer.provideMerge(layerSlowDisk),
                Layer.provideMerge(NodeServices.layer),
              ),
            ),
          );
        }),
    );

    it.effect("keeps an enriched snapshot that streams in before a manual refresh returns", () =>
      Effect.gen(function* () {
        const driver = HarnessDriverKind.make("acpRegistry");
        const instanceId = HarnessInstanceId.make("gemini");
        const initialHarness = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerHarness;
        const pendingHarness = {
          ...initialHarness,
          status: "warning",
          auth: { status: "unknown" },
          checkedAt: "2026-06-10T00:01:00.000Z",
          message: "Checking ACP authentication, models, and commands in the background...",
        } as const satisfies ServerHarness;
        const enrichedHarness = {
          ...initialHarness,
          status: "error",
          auth: { status: "unauthenticated" },
          checkedAt: "2026-06-10T00:01:01.000Z",
          message: "Sign in to Gemini to use this agent.",
        } as const satisfies ServerHarness;
        const snapshotRef = yield* Ref.make<ServerHarness>(initialHarness);
        const changes = yield* PubSub.unbounded<ServerHarness>();
        const publishSnapshot = (harness: ServerHarness) =>
          Ref.set(snapshotRef, harness).pipe(Effect.andThen(PubSub.publish(changes, harness)));
        const releaseRefresh = yield* Deferred.make<void>();
        const instance = {
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: "acpRegistry:gemini" },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyHarnessMaintenanceCapabilities({
                  harness: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Ref.get(snapshotRef),
            // Like a managed provider: publish the probe, let enrichment publish its result,
            // then return the probe after a slow tail such as ACP's refreshMethods.
            refresh: Effect.gen(function* () {
              yield* publishSnapshot(pendingHarness);
              yield* publishSnapshot(enrichedHarness);
              yield* Deferred.await(releaseRefresh);
              return pendingHarness;
            }),
            streamChanges: Stream.fromPubSub(changes),
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
          textGeneration: {} as HarnessInstance["textGeneration"],
        } satisfies HarnessInstance;
        const instanceRegistryLayer = Layer.succeed(
          HarnessInstanceRegistry.HarnessInstanceRegistry,
          {
            getInstance: (requestedId) =>
              Effect.succeed(requestedId === instanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          HarnessRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(instanceRegistryLayer),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "xcode-harness-registry-enriched-refresh-",
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* HarnessRegistry.HarnessRegistry;
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveHarnessStatusCachePath({
            cacheDir: config.harnessStatusCacheDir,
            instanceId,
          });
          expect(yield* registry.getHarnesses).toEqual([expect.objectContaining(initialHarness)]);

          const enrichedObserved = yield* awaitPersistedHarness(
            registry,
            enrichedHarness.checkedAt,
          );
          const refreshed = yield* registry.refreshInstance(instanceId).pipe(Effect.forkChild);
          yield* Fiber.join(enrichedObserved);
          yield* Deferred.succeed(releaseRefresh, undefined);
          const returned = yield* Fiber.join(refreshed);

          const enriched = {
            status: enrichedHarness.status,
            auth: enrichedHarness.auth,
            message: enrichedHarness.message,
            checkedAt: enrichedHarness.checkedAt,
          };
          expect(
            yield* registry.getHarnesses,
            "getHarnesses should hold the enriched snapshot, not the stale pending one refresh returned",
          ).toEqual([expect.objectContaining(enriched)]);
          expect(returned).toEqual([expect.objectContaining(enriched)]);
          expect(yield* readHarnessStatusCache(filePath)).toEqual(
            expect.objectContaining(enriched),
          );
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect(
      "persists authoritative OpenCode removals without resurrecting them on a failed live refresh",
      () =>
        Effect.gen(function* () {
          const openCodeDriver = HarnessDriverKind.make("opencode");
          const openCodeInstanceId = HarnessInstanceId.make("opencode");
          const initialHarness = {
            instanceId: openCodeInstanceId,
            driver: openCodeDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-07-17T00:00:00.000Z",
            version: "1.0.0",
            models: [
              {
                slug: "github/gpt-5",
                name: "GPT-5",
                provider: "GitHub",
                isCustom: false,
                capabilities: null,
              },
              {
                slug: "removed-plugin/model",
                name: "Removed Plugin Model",
                provider: "Removed Plugin",
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerHarness;
          const authoritativeHarness = {
            ...initialHarness,
            checkedAt: "2026-07-17T00:01:00.000Z",
            models: [initialHarness.models[0]!],
          } satisfies ServerHarness;
          const failedHarness = {
            ...authoritativeHarness,
            status: "error",
            auth: { status: "unknown" },
            checkedAt: "2026-07-17T00:02:00.000Z",
            models: [],
            message: "Failed to refresh OpenCode models.",
          } satisfies ServerHarness;
          const changes = yield* PubSub.unbounded<ServerHarness>();
          const instance = {
            instanceId: openCodeInstanceId,
            driverKind: openCodeDriver,
            continuationIdentity: {
              driverKind: openCodeDriver,
              continuationKey: "opencode:instance:opencode",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyHarnessMaintenanceCapabilities({
                    harness: openCodeDriver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Effect.succeed(initialHarness),
              refresh: Effect.succeed(authoritativeHarness),
              streamChanges: Stream.fromPubSub(changes),
              applyUsageLimits: () => Effect.void,
            },
            orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
            textGeneration: {} as HarnessInstance["textGeneration"],
          } satisfies HarnessInstance;
          const layerInstanceRegistry = Layer.succeed(
            HarnessInstanceRegistry.HarnessInstanceRegistry,
            {
              getInstance: (instanceId) =>
                Effect.succeed(instanceId === openCodeInstanceId ? instance : undefined),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
                PubSub.subscribe(pubsub),
              ),
            },
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            HarnessRegistry.layer.pipe(
              Layer.provide(layerUnusedMutator),
              Layer.provideMerge(layerInstanceRegistry),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "xcode-harness-registry-opencode-authoritative-persist-",
                }),
              ),
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* HarnessRegistry.HarnessRegistry;
            const config = yield* ServerConfig.ServerConfig;
            const filePath = yield* resolveHarnessStatusCachePath({
              cacheDir: config.harnessStatusCacheDir,
              instanceId: openCodeInstanceId,
            });

            const authoritativePersisted = yield* awaitPersistedHarness(
              registry,
              authoritativeHarness.checkedAt,
            );
            yield* PubSub.publish(changes, authoritativeHarness);
            yield* Fiber.join(authoritativePersisted);
            let cachedHarness = yield* readHarnessStatusCache(filePath);

            assert.deepStrictEqual(cachedHarness?.models, [authoritativeHarness.models[0]!]);

            const failedPersisted = yield* awaitPersistedHarness(registry, failedHarness.checkedAt);
            yield* PubSub.publish(changes, failedHarness);
            yield* Fiber.join(failedPersisted);
            cachedHarness = yield* readHarnessStatusCache(filePath);

            assert.deepStrictEqual(cachedHarness?.models, [authoritativeHarness.models[0]!]);
            assert.deepStrictEqual((yield* registry.getHarnesses)[0]?.models, [
              authoritativeHarness.models[0]!,
            ]);
          }).pipe(Effect.provide(runtimeServices));
        }),
    );

    it.effect("returns the cached provider list when a manual refresh fails", () =>
      Effect.gen(function* () {
        const codexDriver = HarnessDriverKind.make("codex");
        const codexInstanceId = HarnessInstanceId.make("codex");
        const cachedHarness = {
          instanceId: codexInstanceId,
          driver: codexDriver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-29T10:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerHarness;
        const instance = {
          instanceId: codexInstanceId,
          driverKind: codexDriver,
          continuationIdentity: {
            driverKind: codexDriver,
            continuationKey: "codex:instance:codex",
          },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyHarnessMaintenanceCapabilities({
                  harness: codexDriver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(cachedHarness),
            refresh: Effect.die(new Error("simulated refresh failure")),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
          textGeneration: {} as HarnessInstance["textGeneration"],
        } satisfies HarnessInstance;
        const layerInstanceRegistry = Layer.succeed(
          HarnessInstanceRegistry.HarnessInstanceRegistry,
          {
            getInstance: (instanceId) =>
              Effect.succeed(instanceId === codexInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          HarnessRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "xcode-harness-registry-refresh-failure-",
              }),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* HarnessRegistry.HarnessRegistry;

          assert.deepStrictEqual(yield* registry.getHarnesses, [
            withBundledCompatibility(cachedHarness),
          ]);
          assert.deepStrictEqual(yield* registry.refresh(codexDriver), [
            withBundledCompatibility(cachedHarness),
          ]);
          assert.deepStrictEqual(yield* registry.refreshInstance(codexInstanceId), [
            withBundledCompatibility(cachedHarness),
          ]);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    describe("update results across refreshes", () => {
      const instanceId = HarnessInstanceId.make("codex");

      it.effect.each([
        { status: "unchanged", advisory: "current", retired: true },
        { status: "unchanged", advisory: "behind_latest", retired: false },
        { status: "running", advisory: "current", retired: false },
      ] as const)(
        "a $status update result is retired: $retired when a refresh reports the provider $advisory",
        ({ status, advisory, retired }) =>
          Effect.gen(function* () {
            const snapshot = yield* Ref.make<ServerHarness>(codexUpdateSnapshot("behind_latest"));
            const runtimeServices = yield* buildRegistryOverSnapshot(snapshot);

            yield* Effect.gen(function* () {
              const registry = yield* HarnessRegistry.HarnessRegistry;
              const state = makeUpdateState(status);
              yield* registry.setHarnessMaintenanceActionState({
                instanceIds: [instanceId],
                action: "update",
                state,
              });
              yield* Ref.set(snapshot, codexUpdateSnapshot(advisory));

              const [refreshed] = yield* registry.refresh(HarnessDriverKind.make("codex"));

              expect(refreshed?.updateState).toEqual(retired ? undefined : state);
            }).pipe(Effect.provide(runtimeServices));
          }),
      );
    });

    it.effect("includes unavailable instance snapshots in getHarnesses", () =>
      Effect.gen(function* () {
        const serverSettings = yield* makeMutableServerSettingsService(
          decodeServerSettings(
            deepMerge(encodedDefaultServerSettings, {
              harnessInstances: {
                ...disabledDefaultSlots("codex", "claudeAgent", "cursor", "opencode"),
                [HarnessInstanceId.make("grok_work")]: {
                  driver: HarnessDriverKind.make("grok"),
                  enabled: true,
                  config: { binaryPath: "/opt/grok" },
                },
                [HarnessInstanceId.make("ghost_main")]: {
                  driver: HarnessDriverKind.make("ghostDriver"),
                  displayName: "A fork-only driver we don't ship",
                  enabled: false,
                  config: { arbitrary: "payload" },
                },
              },
            }),
          ),
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const layerHarnessRegistry = HarnessRegistry.layer.pipe(
          Layer.provideMerge(
            HarnessInstanceRegistryHydration.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  PortScanner.layerTest,
                  HarnessInstallationGate.layer,
                  SqlitePersistence.layerMemory,
                ),
              ),
            ),
          ),
          Layer.provideMerge(AntigravityInstallation.AntigravityInstallation.layer),
          Layer.provideMerge(
            Layer.succeed(ServerSettingsModule.ServerSettingsService, serverSettings),
          ),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "xcode-harness-registry-",
            }),
          ),
          Layer.provideMerge(layerTestHttpClient),
          Layer.provideMerge(
            Layer.succeed(
              HarnessEventLoggers.HarnessEventLoggers,
              HarnessEventLoggers.NoOpHarnessEventLoggers,
            ),
          ),
          Layer.provideMerge(HarnessLatestVersions.layer),
          Layer.provideMerge(Layer.merge(McpHarnessSessions.layer, HarnessSecretInputs.layer)),
          Layer.provideMerge(ModelManifest.layerTest),
          Layer.provideMerge(ResetCreditCoordinator.layerTest),
          Layer.provideMerge(
            OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
        );
        const runtimeServices = yield* Layer.build(layerHarnessRegistry).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* HarnessRegistry.HarnessRegistry;
          const harnesses = yield* registry.getHarnesses;
          const ghost = harnesses.find((harness) => harness.instanceId === "ghost_main");

          assert.notStrictEqual(ghost, undefined);
          assert.strictEqual(ghost?.driver, "ghostDriver");
          assert.strictEqual(ghost?.availability, "unavailable");
          assert.strictEqual(Object.hasOwn(ghost ?? {}, "setup"), false);
          assert.match(ghost?.unavailableReason ?? "", /ghostDriver/);
          assert.isFalse(harnesses.some((harness) => harness.instanceId === "grok"));
          assert.include(
            harnesses.find((harness) => harness.instanceId === "grok_work"),
            {
              driver: HarnessDriverKind.make("grok"),
              enabled: false,
              availability: "unavailable",
            },
          );
          assert.include(
            harnesses.find((harness) => harness.instanceId === "cursor"),
            {
              driver: HarnessDriverKind.make("cursor"),
              displayName: "Grok Build",
            },
          );
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("re-probes when settings change the codex binaryPath", () =>
      Effect.gen(function* () {
        const firstMissing = `xcode_codex_first_`;
        const secondMissing = `xcode_codex_second_`;
        const spawnedCommands: Array<string> = [];
        const secondProbeStarted = yield* Deferred.make<void>();
        const releaseSecondProbe = yield* Deferred.make<void>();
        const allowLazySettingsStream = yield* Deferred.make<void>();
        const mutableServerSettings = yield* makeMutableServerSettingsService(
          decodeServerSettings(
            deepMerge(encodedDefaultServerSettings, {
              harnessInstances: {
                ...disabledDefaultSlots("claudeAgent", "cursor", "grok", "opencode"),
                [HarnessInstanceId.make("codex")]: {
                  driver: HarnessDriverKind.make("codex"),
                  enabled: true,
                  config: { binaryPath: firstMissing },
                },
              },
            }),
          ),
        );
        const serverSettings = {
          ...mutableServerSettings,
          streamChanges: Stream.unwrap(
            Deferred.await(allowLazySettingsStream).pipe(
              Effect.as(mutableServerSettings.streamChanges),
            ),
          ),
        } satisfies ServerSettingsModule.ServerSettingsService["Service"];
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const layerHarnessRegistry = HarnessRegistry.layer.pipe(
          Layer.provideMerge(
            HarnessInstanceRegistryHydration.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  PortScanner.layerTest,
                  HarnessInstallationGate.layer,
                  SqlitePersistence.layerMemory,
                ),
              ),
            ),
          ),
          Layer.provideMerge(AntigravityInstallation.AntigravityInstallation.layer),
          Layer.provideMerge(
            Layer.succeed(ServerSettingsModule.ServerSettingsService, serverSettings),
          ),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "xcode-harness-registry-",
            }),
          ),
          Layer.provideMerge(layerTestHttpClient),
          Layer.provideMerge(
            Layer.succeed(
              HarnessEventLoggers.HarnessEventLoggers,
              HarnessEventLoggers.NoOpHarnessEventLoggers,
            ),
          ),
          Layer.provideMerge(HarnessLatestVersions.layer),
          Layer.provideMerge(Layer.merge(McpHarnessSessions.layer, HarnessSecretInputs.layer)),
          Layer.provideMerge(ModelManifest.layerTest),
          Layer.provideMerge(ResetCreditCoordinator.layerTest),
          Layer.provideMerge(
            OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
          ),
          Layer.updateService(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
            ChildProcessSpawner.make((command) => {
              if (command._tag !== "StandardCommand") return spawner.spawn(command);
              spawnedCommands.push(command.command);
              const beforeSpawn =
                command.command === secondMissing
                  ? Deferred.succeed(secondProbeStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseSecondProbe)),
                    )
                  : Effect.void;
              return beforeSpawn.pipe(Effect.andThen(spawner.spawn(command)));
            }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
        );
        const runtimeServices = yield* Layer.build(layerHarnessRegistry).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* HarnessRegistry.HarnessRegistry;
          const codexSnapshots = registry.streamChanges.pipe(
            Stream.map((harnesses) => harnesses.find((harness) => harness.instanceId === "codex")),
            Stream.filter((harness): harness is ServerHarness => harness !== undefined),
          );
          const firstError = yield* Stream.toPull(
            codexSnapshots.pipe(Stream.filter((harness) => harness.status === "error")),
          );
          const currentCodex = (yield* registry.getHarnesses).find(
            (harness) => harness.instanceId === "codex",
          );
          const initialCodex =
            currentCodex?.status === "error" ? currentCodex : (yield* firstError)[0];
          assert.strictEqual(initialCodex?.status, "error");
          assert.strictEqual(initialCodex?.installed, false);
          assert.deepStrictEqual(spawnedCommands, [firstMissing]);

          const pendingRebuild = yield* Stream.toPull(
            codexSnapshots.pipe(
              Stream.filter((harness) => harness.status === "warning" && !harness.installed),
            ),
          );
          yield* serverSettings.updateSettings({
            harnessInstances: {
              ...disabledDefaultSlots("claudeAgent", "cursor", "grok", "opencode"),
              [HarnessInstanceId.make("codex")]: {
                driver: HarnessDriverKind.make("codex"),
                enabled: true,
                config: { binaryPath: secondMissing },
              },
            },
          });
          yield* Deferred.succeed(allowLazySettingsStream, undefined);

          yield* Deferred.await(secondProbeStarted);
          yield* pendingRebuild;
          const rebuiltError = yield* Stream.toPull(
            codexSnapshots.pipe(Stream.filter((harness) => harness.status === "error")),
          );
          yield* Deferred.succeed(releaseSecondProbe, undefined);
          const [reprobedCodex] = yield* rebuiltError;
          assert.deepStrictEqual(spawnedCommands, [firstMissing, secondMissing]);
          assert.strictEqual(reprobedCodex?.status, "error");
          assert.strictEqual(reprobedCodex?.installed, false);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("ignores streamChanges from a replaced instance draining an active session", () =>
      Effect.gen(function* () {
        const driver = HarnessDriverKind.make("claudeAgent");
        const instanceId = HarnessInstanceId.make("claudeAgent");
        const builtInModel = {
          slug: "claude-sonnet-5-5",
          name: "Sonnet 5.5",
          provider: "test",
          isCustom: false,
          capabilities: null,
        } as const;
        const customModel = {
          slug: "custom-model",
          name: "Custom Model",
          provider: "test",
          isCustom: true,
          capabilities: null,
        } as const;
        const firstSnapshot = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "2.1.332",
          models: [builtInModel],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerHarness;
        const secondSnapshot = {
          ...firstSnapshot,
          checkedAt: "2026-06-10T00:01:00.000Z",
          models: [builtInModel, customModel],
        } satisfies ServerHarness;
        const staleUsageSnapshot = {
          ...firstSnapshot,
          usageLimits: {
            checkedAt: "2026-06-10T00:02:00.000Z",
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "5h",
                usedPercent: 42,
              },
            ],
          },
        } satisfies ServerHarness;
        const staleSnapshotReady = yield* Deferred.make<void>();
        const staleSnapshotHandled = yield* Deferred.make<void>();
        // The consumer pulls again only after handling the stale snapshot, which ends this stream.
        const firstChanges = Stream.fromEffect(
          Deferred.await(staleSnapshotReady).pipe(Effect.as(staleUsageSnapshot)),
        ).pipe(Stream.onEnd(Deferred.succeed(staleSnapshotHandled, undefined)));
        const makeInstance = (
          snapshot: ServerHarness,
          changes: Stream.Stream<ServerHarness>,
        ): HarnessInstance => ({
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: "claude:draining-test" },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyHarnessMaintenanceCapabilities({
                  harness: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(snapshot),
            refresh: Effect.succeed(snapshot),
            streamChanges: changes,
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
          textGeneration: {} as HarnessInstance["textGeneration"],
        });
        const first = makeInstance(firstSnapshot, firstChanges);
        const second = makeInstance(secondSnapshot, Stream.never);
        const currentInstance = yield* Ref.make<HarnessInstance>(first);
        const instanceChanges = yield* PubSub.unbounded<void>();
        const layerInstanceRegistry = Layer.succeed(
          HarnessInstanceRegistry.HarnessInstanceRegistry,
          {
            getInstance: (requestedId) =>
              requestedId === instanceId ? Ref.get(currentInstance) : Effect.undefined,
            listInstances: Ref.get(currentInstance).pipe(Effect.map((instance) => [instance])),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.fromPubSub(instanceChanges),
            subscribeChanges: PubSub.subscribe(instanceChanges),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          HarnessRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "xcode-harness-registry-stale-stream-",
              }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* HarnessRegistry.HarnessRegistry;
          const secondPersisted = yield* awaitPersistedHarness(registry, secondSnapshot.checkedAt);
          yield* Ref.set(currentInstance, second);
          yield* PubSub.publish(instanceChanges, undefined);
          yield* Fiber.join(secondPersisted);
          expect((yield* registry.getHarnesses)[0]?.models.map((m) => m.slug)).toEqual([
            builtInModel.slug,
            customModel.slug,
          ]);

          yield* Deferred.succeed(staleSnapshotReady, undefined);
          yield* Deferred.await(staleSnapshotHandled);

          expect((yield* registry.getHarnesses)[0]?.models.map((m) => m.slug)).toEqual([
            builtInModel.slug,
            customModel.slug,
          ]);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );
  });

  describe("checkClaudeHarnessStatus", () => {
    it.effect("explains a missing Claude binary without exposing wrapper output", () =>
      Effect.gen(function* () {
        for (const [stderr, missing] of [
          ["Error: claude native binary not installed.\nprivate-token", true],
          ["private-token", false],
        ] as const) {
          const status = yield* checkClaudeHarnessStatus(defaultClaudeSettings).pipe(
            Effect.provide(layerMockSpawner(() => ({ stdout: "", stderr, code: 1 }))),
          );
          assert.strictEqual(status.status, "error");
          assert.strictEqual(
            status.message?.startsWith("Error: claude native binary not installed."),
            missing,
          );
          assert.ok(!status.message?.includes("private-token"));
        }
      }),
    );

    it.effect("reports an unexecutable Claude launcher without disclosing its path", () =>
      Effect.gen(function* () {
        const spawner = ChildProcessSpawner.make(() =>
          Effect.die(Object.assign(new Error("spawn /private/path"), { code: "ENOEXEC" })),
        );
        const status = yield* checkClaudeHarnessStatus(defaultClaudeSettings).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.installed, true);
        assert.ok(status.message?.includes("ENOEXEC"));
        assert.ok(!status.message?.includes("/private/path"));
      }),
    );

    it.effect("runs the Claude version and capabilities checks concurrently (#40141)", () =>
      Effect.gen(function* () {
        const versionStarted = yield* Deferred.make<void>();
        const probeStarted = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make(() =>
          Deferred.succeed(versionStarted, undefined).pipe(
            Effect.andThen(Deferred.await(probeStarted)),
            Effect.as(mockHandle({ stdout: "2.1.0\n", stderr: "", code: 0 })),
          ),
        );
        const check = yield* checkClaudeHarnessStatus(
          defaultClaudeSettings,
          () =>
            Deferred.succeed(probeStarted, undefined).pipe(
              Effect.andThen(Deferred.await(versionStarted)),
              Effect.andThen(claudeCapabilities({ subscriptionType: "max" })()),
            ),
          { ANTHROPIC_BASE_URL: "" },
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 minute");
        const status = yield* Fiber.join(check);
        assert.strictEqual(status.version, "2.1.0");
        assert.strictEqual(status.status, "ready");
      }),
    );

    it.effect("adds models Claude Code reports that the catalog does not know", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeHarnessStatus(
          {
            ...defaultClaudeSettings,
            customModels: [{ slug: "gateway/kimi-3[1m]", name: "Kimi (mine)" }],
          },
          claudeCapabilities({
            models: [
              { value: "default", displayName: "Default", description: "" },
              { value: "sonnet", displayName: "Sonnet", description: "" },
              { value: "claude-haiku-4-5[1m]", displayName: "Haiku", description: "" },
              {
                value: "best",
                resolvedModel: "claude-opus-5[1m]",
                displayName: "Best",
                description: "",
              },
              { value: "gateway/kimi-3[1m]", displayName: "Kimi 3", description: "" },
              { value: "gateway/glm-5[1m]", displayName: "GLM 5", description: "" },
              { value: "gateway/glm-5", displayName: "GLM 5 again", description: "" },
              {
                value: "gateway/claude-relay",
                displayName: "Claude Relay",
                description: "",
                supportsEffort: true,
                supportedEffortLevels: ["low", "high"],
              },
            ],
          }),
        );
        const catalogSlugs = new Set(BUNDLED_CLAUDE_MODEL_CATALOG.models.map((m) => m.model.slug));
        const added = status.models.filter((model) => !catalogSlugs.has(model.slug));

        assert.deepStrictEqual(
          added.map((model) => [model.slug, model.name, model.isCustom]),
          [
            ["gateway/glm-5[1m]", "GLM 5", false],
            ["gateway/claude-relay", "Claude Relay", false],
            ["gateway/kimi-3[1m]", "Kimi (mine)", true],
          ],
        );
        assert.strictEqual(status.modelsIncomplete, undefined);
        assert.deepStrictEqual(added[0]?.capabilities?.optionDescriptors, []);
        assert.deepStrictEqual(added[1]?.capabilities?.optionDescriptors, [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "default", label: "Default", isDefault: true },
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
            ],
          },
        ]);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("leaves skills unscanned until a project's composer asks for them", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "xcode-claude-skills-home-" });
        yield* fs.makeDirectory(path.join(homePath, "skills", "review"), { recursive: true });
        yield* fs.writeFileString(
          path.join(homePath, "skills", "review", "SKILL.md"),
          "---\nname: review\ndescription: Review a change\n---\n",
        );
        const settings = { ...defaultClaudeSettings, homePath };

        const status = yield* checkClaudeHarnessStatus(settings, claudeCapabilities(), {
          ANTHROPIC_BASE_URL: "",
        });
        assert.deepStrictEqual(status.skills, []);

        const workspace = yield* probeClaudeWorkspaceSnapshot(
          settings,
          status as ServerHarness,
          path.join(homePath, "missing-project"),
          { ANTHROPIC_BASE_URL: "" },
        );
        assert.deepStrictEqual(
          workspace.skills.map((skill) => skill.name),
          ["review"],
        );
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("reports a logged-out CLI as unauthenticated", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeHarnessStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          { ANTHROPIC_BASE_URL: "" },
        );
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.auth.status, "unauthenticated");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect.each([
      { source: "inherited HTTPS endpoint", baseUrl: "https://proxy.example/api", overrides: [] },
      {
        source: "instance HTTP endpoint overriding Anthropic",
        baseUrl: "https://api.anthropic.com",
        overrides: [
          { name: "ANTHROPIC_BASE_URL", value: "http://localhost:8080", sensitive: false },
        ],
      },
    ])("keeps Claude ready with an empty first-party account: $source", ({ baseUrl, overrides }) =>
      Effect.gen(function* () {
        const environment = yield* mergeHarnessInstanceEnvironment(overrides, {
          ANTHROPIC_BASE_URL: baseUrl,
        });
        const status = yield* checkClaudeHarnessStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          environment,
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "customEndpoint");
        assert.strictEqual(status.auth.label, "Custom API endpoint");
        assert.strictEqual(status.modelsIncomplete, true);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect.each(["firstParty", "gateway"])("uses the settings endpoint: %s", (apiProvider) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "xcode-claude-settings-",
        });
        yield* fileSystem.writeFileString(
          path.join(configDir, "settings.json"),
          JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://hub.example.ts.net:8317" } }),
        );
        const stateDir = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.makeDirectory(path.join(stateDir, ".claude"));
        yield* fileSystem.writeFileString(
          path.join(stateDir, ".claude", "settings.json"),
          JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://state-dir.example" } }),
        );
        const status = yield* checkClaudeHarnessStatus(
          { ...defaultClaudeSettings, homePath: configDir },
          claudeCapabilities({
            tokenSource: "ANTHROPIC_AUTH_TOKEN",
            apiKeySource: "none",
            apiProvider,
          }),
          { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
          stateDir,
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.type, "customEndpoint");
        assert.strictEqual(status.auth.label, "Custom API endpoint");
        assert.strictEqual(status.auth.endpoint, "https://hub.example.ts.net:8317");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect(
      "keeps Claude logged out when the instance endpoint is https://api.anthropic.com",
      () =>
        Effect.gen(function* () {
          const environment = yield* mergeHarnessInstanceEnvironment(
            [{ name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false }],
            { ANTHROPIC_BASE_URL: "https://proxy.example/api" },
          );
          const status = yield* checkClaudeHarnessStatus(
            defaultClaudeSettings,
            claudeCapabilities({
              tokenSource: "none",
              apiKeySource: "none",
              apiProvider: "firstParty",
            }),
            environment,
          );
          assert.strictEqual(status.status, "error");
          assert.strictEqual(status.auth.status, "unauthenticated");
          assert.strictEqual(status.auth.type, undefined);
        }).pipe(
          Effect.provide(
            layerMockSpawner((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
    );

    it.effect("keeps an API key install authenticated when it reports no token source", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeHarnessStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "ANTHROPIC_API_KEY",
            apiProvider: "firstParty",
          }),
          { ANTHROPIC_BASE_URL: "" },
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.label, "Claude API Key");
        assert.strictEqual(status.modelsIncomplete, undefined);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("keeps a CLI that says nothing about its account authenticated", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeHarnessStatus(defaultClaudeSettings, claudeCapabilities());
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );
  });
});
