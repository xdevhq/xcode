import * as CodexErrors from "effect-codex-app-server/errors";
import { vi } from "vite-plus/test";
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
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  EnvironmentId,
  ClaudeSettings,
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  HARNESS_WORKSPACE_SNAPSHOT_TTL_MS,
  HarnessDriverKind,
  HarnessInstanceId,
  ServerSettings,
  ServerSettingsError,
  ServerHarness,
  type ServerHarnessSlashCommand,
  type ServerHarnessUpdateState,
  type ServerHarnessVersionAdvisoryStatus,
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
  mapCodexModelCapabilities,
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
vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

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

const layerUnusedMutator = Layer.mock(
  HarnessInstanceRegistryMutator.HarnessInstanceRegistryMutator,
)({});

const layerTestHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
).pipe(Layer.provideMerge(ModelManifest.layerTest));

const layerBackgroundPolicyAlwaysRun = Layer.mock(BackgroundPolicy.BackgroundPolicy)({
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
});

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
      const cmd = command as unknown as { args: ReadonlyArray<string> };
      return Effect.succeed(mockHandle(handler(cmd.args)));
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

const codexUpdateSnapshot = (advisory: ServerHarnessVersionAdvisoryStatus) =>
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
      latestVersion: advisory === "unknown" ? null : advisory === "current" ? "1.0.0" : "2.0.0",
      updateCommand: null,
      canUpdate: true,
      checkedAt: "2026-06-10T00:00:00.000Z",
      message: null,
    },
  }) as const satisfies ServerHarness;

const makeUpdateState = (status: ServerHarnessUpdateState["status"]) =>
  ({
    status,
    startedAt: "2026-06-10T00:00:00.000Z",
    finishedAt: status === "queued" || status === "running" ? null : "2026-06-10T00:01:00.000Z",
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

const layerTestNodeServices = Layer.mergeAll(
  HarnessLatestVersions.layer,
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
    endpoint: Effect.succeed("unused-private-pipe"),
  }),
  Layer.mock(CodexInstallation.CodexInstallation)({
    managedDirectory: "unused-managed-installation",
  }),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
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

    it.effect("allows a slow successful Codex probe with a configured budget", () =>
      Effect.gen(function* () {
        const fiber = yield* checkCodexHarnessStatus(
          defaultCodexSettings,
          () => Effect.sleep("22 seconds").pipe(Effect.as(makeCodexProbeSnapshot())),
          { XCODEAPP_CODEX_PROBE_TIMEOUT_MS: "60000" },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("22 seconds");
        const status = yield* Fiber.join(fiber);
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
      }),
    );

    it.effect("labels the plan the usage read reports over the cached login plan", () =>
      Effect.gen(function* () {
        const statusWithUsagePlan = (planType: string | null) =>
          checkCodexHarnessStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                rateLimits: { snapshot: { planType }, resetCredits: null },
              }),
            ),
          );

        const downgraded = yield* statusWithUsagePlan("free");
        assert.strictEqual(downgraded.auth.label, "ChatGPT Free Subscription");

        const unreported = yield* statusWithUsagePlan(null);
        assert.strictEqual(unreported.auth.label, "ChatGPT Pro 200 Subscription");

        const unknown = yield* statusWithUsagePlan("unknown");
        assert.strictEqual(unknown.auth.label, "ChatGPT Pro 200 Subscription");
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
          "Codex CLI is not authenticated. Run `codex login` and try again.",
        );
        assert.deepStrictEqual(status.usageLimits?.unavailable, {
          reason: "probeFailed",
          message: "Codex CLI is not authenticated. Run `codex login` and try again.",
        });
      }),
    );

    it.effect("names the instance's CODEX_HOME in the sign-in hint for a custom home", () =>
      Effect.gen(function* () {
        const homePath = "/srv/codex-work-home";
        const status = yield* checkCodexHarnessStatus(
          decodeCodexSettings({ binaryPath: "codex", homePath }),
          () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                account: { account: null, requiresOpenaiAuth: true },
              }),
            ),
        );

        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.include(status.message ?? "", "CODEX_HOME");
        assert.include(status.message ?? "", homePath);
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

    it.effect("offers cyber access only on catalog models that advertise it", () =>
      Effect.gen(function* () {
        const catalogModel = (slug: string, cyber?: Array<"standard" | "daybreakBlue">) => ({
          slug,
          name: slug,
          provider: "test",
          isCustom: false,
          capabilities: mapCodexModelCapabilities({
            additionalSpeedTiers: [],
            ...(cyber ? { availableAccessPrograms: { cyber } } : {}),
            defaultReasoningEffort: "medium",
            description: slug,
            displayName: slug,
            hidden: false,
            id: slug,
            isDefault: false,
            model: slug,
            supportedReasoningEfforts: [],
          }),
        });
        const defaultPrograms = (snapshot: Partial<CodexAppServerHarnessSnapshot>) =>
          checkCodexHarnessStatus(decodeCodexSettings({ customModels: ["my-model"] }), () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                models: [
                  catalogModel("both", ["standard", "daybreakBlue"]),
                  catalogModel("daybreak-only", ["daybreakBlue"]),
                  catalogModel("plain"),
                ],
                ...snapshot,
              }),
            ),
          ).pipe(
            Effect.map((status) =>
              Object.fromEntries(
                status.models.map((model) => {
                  const descriptor = model.capabilities?.optionDescriptors?.find(
                    (option) => option.id === "cyberAccessProgram",
                  );
                  return [
                    model.slug,
                    descriptor?.type === "select"
                      ? (descriptor.currentValue ?? "no default")
                      : null,
                  ];
                }),
              ),
            ),
          );

        assert.deepStrictEqual(yield* defaultPrograms({ daybreakEnabled: false }), {
          both: "standard",
          "daybreak-only": "daybreakBlue",
          plain: null,
          "my-model": null,
        });
        assert.deepStrictEqual(yield* defaultPrograms({ daybreakEnabled: true }), {
          both: "daybreakBlue",
          "daybreak-only": "daybreakBlue",
          plain: null,
          "my-model": null,
        });
        // An unread config keeps the choice but cannot know Codex's default.
        assert.deepStrictEqual(yield* defaultPrograms({}), {
          both: "no default",
          "daybreak-only": "no default",
          plain: null,
          "my-model": null,
        });
        assert.deepStrictEqual(
          yield* defaultPrograms({
            account: { account: { type: "apiKey" }, requiresOpenaiAuth: false },
            cyberAccessProgramsUnavailable: true,
          }),
          { both: null, "daybreak-only": null, plain: null, "my-model": null },
        );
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

    it.effect("keeps a prerelease --version unclassified instead of reading it as stable", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const { binaryPath } = yield* writeFakeCodexCli(
          [
            `[ "$1" = "--version" ] && { echo "codex-cli 0.159.0-alpha.1"; exit 0; }`,
            OBSOLETE_CODEX_APP_SERVER,
          ].join("\n"),
        );

        const status = yield* checkCodexHarnessStatus(decodeCodexSettings({ binaryPath }));

        assert.strictEqual(status.version, "0.159.0-alpha.1");
        const classified = withBundledCompatibility({
          ...status,
          instanceId: HarnessInstanceId.make("codex"),
          driver: HarnessDriverKind.make("codex"),
        });
        assert.strictEqual(classified.compatibilityAdvisory?.status, "unknown");
      }),
    );

    it.effect("keeps the probe failure without a version when --version also fails", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const { binaryPath } = yield* writeFakeCodexCli(
          [
            `[ "$1" = "--version" ] && { echo "codex 0.1.0" >&2; exit 3; }`,
            OBSOLETE_CODEX_APP_SERVER,
          ].join("\n"),
        );

        const status = yield* checkCodexHarnessStatus(decodeCodexSettings({ binaryPath }));

        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.installed, true);
        assert.strictEqual(status.version, null);
        assert.match(status.message ?? "", /^Codex app-server provider probe failed: /);
      }),
    );

    it.effect("bounds a hanging Codex --version fallback and releases its process scope", () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined));
            return ChildProcessSpawner.makeHandle({
              ...mockHandle({ stdout: "", stderr: "", code: 0 }),
              exitCode: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
            });
          }),
        );
        const fiber = yield* checkCodexHarnessStatus(defaultCodexSettings, () =>
          Effect.fail(new CodexErrors.CodexAppServerProcessExitedError({ code: 1 })),
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.forkChild,
        );
        yield* Deferred.await(started);
        yield* TestClock.adjust("4 seconds");
        const status = yield* Fiber.join(fiber);
        assert.strictEqual(status.version, null);
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.installed, true);
        assert.match(status.message ?? "", /^Codex app-server provider probe failed: /);
        assert.isTrue(yield* Deferred.isDone(released));
      }),
    );

    it.effect("shows Codex usage that answers after three seconds inside the probe budget", () =>
      Effect.gen(function* () {
        const usageRequested = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            const scope = yield* Effect.scope;
            const output = yield* Queue.unbounded<Uint8Array>();
            const send = (message: unknown) =>
              Queue.offer(output, encoder.encode(`${JSON.stringify(message)}\n`));
            const results: Record<string, unknown> = {
              initialize: {
                userAgent: "codex_cli_rs/0.167.0",
                codexHome: "/nonexistent-codex-home",
                platformFamily: "unix",
                platformOs: "linux",
              },
              "account/read": {
                account: { type: "chatgpt", email: "test@example.com", planType: "pro" },
                requiresOpenaiAuth: true,
              },
              "config/read": { config: {}, origins: {} },
              "skills/list": { data: [] },
              "model/list": { data: [] },
            };
            const answer = (line: string) => {
              const { id, method } = JSON.parse(line) as { id?: number; method?: string };
              if (id === undefined || method === undefined) return Effect.void;
              if (method !== "account/rateLimits/read") {
                return send({ id, result: results[method] ?? {} });
              }
              return Deferred.succeed(usageRequested, undefined).pipe(
                Effect.andThen(Effect.sleep("4 seconds")),
                Effect.andThen(
                  send({
                    id,
                    result: {
                      rateLimits: {
                        limitId: "codex",
                        planType: "pro",
                        primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 2e9 },
                      },
                      rateLimitsByLimitId: null,
                      rateLimitResetCredits: null,
                      accountId: null,
                    },
                  }),
                ),
                Effect.forkIn(scope),
              );
            };
            const decoder = new TextDecoder();
            let buffered = "";
            return ChildProcessSpawner.makeHandle({
              ...mockHandle({ stdout: "", stderr: "", code: 0 }),
              exitCode: Effect.never,
              isRunning: Effect.succeed(true),
              stdin: Sink.forEach((chunk: Uint8Array) => {
                buffered += decoder.decode(chunk, { stream: true });
                const lines = buffered.split("\n");
                buffered = lines.pop() ?? "";
                return Effect.forEach(lines.filter(Boolean), answer, { discard: true });
              }),
              stdout: Stream.fromQueue(output),
            });
          }),
        );
        const fiber = yield* checkCodexHarnessStatus(defaultCodexSettings).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.forkChild,
        );
        yield* Deferred.await(usageRequested);
        yield* TestClock.adjust("25 seconds");
        const status = yield* Fiber.join(fiber);

        assert.strictEqual(status.auth.status, "authenticated");
        assert.isUndefined(status.usageLimits?.unavailable);
        assert.strictEqual(status.usageLimits?.windows[0]?.usedPercent, 42);
      }),
    );

    it.effect("does not run --version when the Codex executable cannot start", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { directory, binaryPath } = yield* writeFakeCodexCli(
          `touch "$(dirname "$0")/ran"; echo 0.1.4161006`,
        );

        const status = yield* checkCodexHarnessStatus(decodeCodexSettings({ binaryPath }), () =>
          Effect.fail(
            new CodexErrors.CodexAppServerSpawnError({
              command: `${binaryPath} app-server`,
              cause: new Error("spawn ENOENT"),
            }),
          ),
        );

        assert.strictEqual(status.installed, false);
        assert.strictEqual(status.version, null);
        assert.isFalse(yield* fs.exists(path.join(directory, "ran")));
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

    it("does not bring back models the installed CLI is too old to run", () => {
      const pendingHarness = {
        instanceId: HarnessInstanceId.make("claudeAgent"),
        driver: HarnessDriverKind.make("claudeAgent"),
        status: "warning",
        enabled: true,
        installed: false,
        auth: { status: "unknown" },
        checkedAt: "2026-04-14T00:00:00.000Z",
        version: null,
        models: [
          {
            slug: "claude-old",
            name: "Old",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "claude-next",
            name: "Next",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerHarness;
      const probedHarness = {
        ...pendingHarness,
        status: "ready",
        installed: true,
        auth: { status: "authenticated" },
        version: "1.0.0",
        models: [pendingHarness.models[0]],
        updateRequiredModels: [{ slug: "claude-next", name: "Next", minVersion: "1.1.0" }],
      } satisfies ServerHarness;

      assert.deepStrictEqual(
        HarnessRegistry.mergeHarnessSnapshot(pendingHarness, probedHarness).models,
        [...probedHarness.models],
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

    it.each([
      ["cursor", "error"],
      ["muse", "error"],
      ["fx", "warning"],
    ] as const)("drops %s models a completed listing no longer returns", (driver, failedStatus) => {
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
        status: failedStatus,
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
      const refreshedHarness = {
        ...cachedHarness,
        checkedAt: "2026-10-03T00:01:00.000Z",
        models: [defaultModel, currentModel, customModel],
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

      it("does not restore disconnected Pi models after a later discovery failure", () => {
        const afterRemoval = HarnessRegistry.mergeHarnessSnapshot(cachedHarness, refreshedHarness);
        assert.deepStrictEqual(
          HarnessRegistry.mergeHarnessSnapshot(afterRemoval, failedHarness).models,
          [defaultModel, customModel, currentModel],
        );
      });

      it.effect(
        "persists Pi inventory removals across failed refreshes and registry restarts",
        () =>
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
                continuationKey: "pi:instance:pi-personal",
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
            const retainedModels = [defaultModel, customModel, currentModel];

            for (const restarted of [false, true]) {
              yield* Ref.set(currentHarness, pendingHarness);
              yield* Effect.gen(function* () {
                const registry = yield* HarnessRegistry.HarnessRegistry;
                assert.deepStrictEqual(
                  (yield* registry.getHarnesses)[0]?.models,
                  restarted
                    ? retainedModels
                    : [defaultModel, customModel, currentModel, removedModel],
                );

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
                prefix: "xcode-pi-model-cache-",
              }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
            ),
          ),
      );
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
        }).pipe(Effect.provide(Layer.mock(SecretResolver.SecretResolver)({})));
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

      it("does not invent an account after sign-out, disable, uninstall, or for other providers", () => {
        const untouched = [
          { ...restartProbe, auth: { status: "unauthenticated" } },
          { ...restartProbe, status: "disabled", enabled: false },
          { ...restartProbe, status: "error", installed: false },
          { ...restartProbe, driver: HarnessDriverKind.make("codex") },
          { ...restartProbe, auth: { status: "unknown", type: "gemini-api-key" } },
        ] satisfies ReadonlyArray<ServerHarness>;
        for (const next of untouched) {
          const merged = HarnessRegistry.mergeHarnessSnapshot(signedIn, next);
          assert.deepStrictEqual(merged.auth, next.auth);
          assert.equal(merged.status, next.status);
          assert.equal(merged.message, next.message);
        }
        assert.deepStrictEqual(
          HarnessRegistry.mergeHarnessSnapshot(
            { ...signedIn, auth: { status: "unknown" } },
            restartProbe,
          ).auth,
          { status: "unknown" },
        );
        assert.equal(
          HarnessRegistry.mergeHarnessSnapshot(
            { ...signedIn, driver: HarnessDriverKind.make("codex") },
            restartProbe,
          ).auth.status,
          "unknown",
        );
        assert.deepStrictEqual(
          HarnessRegistry.mergeHarnessSnapshot(signedIn, {
            ...restartProbe,
            auth: { status: "unknown", type: "oauth-personal" },
          }).auth,
          signedIn.auth,
        );
      });

      it("keeps scanned folders through health checks until Antigravity cannot run", () => {
        const scanned = ["/project", "/plain"].reduce<ServerHarness>(
          (harness, cwd) =>
            HarnessRegistry.upsertHarnessWorkspaceSnapshot(harness, cwd, {
              ...signedIn,
              skills: [{ name: "review", path: `${cwd}/SKILL.md`, enabled: true }],
            }),
          signedIn,
        );
        const healthCheck = { ...signedIn, checkedAt: "2026-09-05T00:01:00.000Z" };
        const sessionFolder = {
          cwd: "/project",
          checkedAt: healthCheck.checkedAt,
          slashCommands: [{ name: "swarm" }],
          skills: [],
        };
        const kept = [
          healthCheck,
          restartProbe,
          { ...restartProbe, installed: false, version: null },
        ] satisfies ReadonlyArray<ServerHarness>;
        for (const next of kept) {
          assert.deepStrictEqual(
            HarnessRegistry.mergeHarnessSnapshot(scanned, { ...next, workspaceSnapshots: [] })
              .workspaceSnapshots,
            scanned.workspaceSnapshots,
          );
        }
        assert.deepStrictEqual(
          HarnessRegistry.mergeHarnessSnapshot(scanned, {
            ...healthCheck,
            workspaceSnapshots: [sessionFolder],
          }).workspaceSnapshots,
          [...scanned.workspaceSnapshots!.slice(1), sessionFolder],
        );
        const cleared = [
          { ...healthCheck, auth: { status: "unauthenticated" } },
          { ...healthCheck, status: "disabled", enabled: false },
          { ...healthCheck, status: "error", installed: false },
        ] satisfies ReadonlyArray<ServerHarness>;
        for (const next of cleared) {
          assert.deepStrictEqual(
            HarnessRegistry.mergeHarnessSnapshot(scanned, { ...next, workspaceSnapshots: [] })
              .workspaceSnapshots,
            [],
          );
        }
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
                    Effect.as(
                      makeManualOnlyHarnessMaintenanceCapabilities({
                        harness: driver,
                        packageName: `${name}-package`,
                      }),
                    ),
                  ),
                getSnapshot: Ref.get(snapshotRef),
                refresh: Ref.update(probes, (count) => count + 1).pipe(
                  Effect.andThen(Ref.get(snapshotRef)),
                ),
                refreshUsage: Ref.update(snapshotRef, (current) => ({
                  ...current,
                  usageLimits: { checkedAt: "2026-06-10T00:05:00.000Z", windows: [] },
                })),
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
            return { instance, invalidations, probes, takeMaintenanceReads };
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

          yield* registry.invalidateModelCaches({ instanceId: first.instance.instanceId });
          // The instance refresh that follows resolves installer metadata fresh itself.
          assert.deepStrictEqual(yield* first.takeMaintenanceReads, [false]);
          assert.strictEqual(yield* Ref.get(forceRefreshCalls), 1);
          assert.strictEqual(yield* Ref.get(first.invalidations), 1);
          assert.strictEqual(yield* Ref.get(second.invalidations), 0);
          assert.strictEqual(yield* readCachedVersion("codex_first-package"), "2.0.0");
          assert.strictEqual(yield* readCachedVersion("codex_second-package"), "1.0.0");

          yield* registry.invalidateModelCaches({});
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
                  Layer.mock(HarnessInstanceRegistryMutator.HarnessInstanceRegistryMutator)({
                    rebuild: (ids) => Effect.sync(() => void rebuilt.push(ids)),
                  }),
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

    it.effect("publishes a new label for an instance the registry kept live", () =>
      Effect.gen(function* () {
        const driver = HarnessDriverKind.make("antigravity");
        const instanceId = HarnessInstanceId.make("account-a");
        let displayName = "Account A";
        const instance: HarnessInstance = {
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: "antigravity:account-a" },
          get displayName() {
            return displayName;
          },
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyHarnessMaintenanceCapabilities({
                  harness: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.sync(() => ({
              instanceId,
              driver,
              displayName,
              status: "ready" as const,
              enabled: true,
              installed: true,
              auth: { status: "authenticated" as const },
              checkedAt: "1970-01-01T00:00:00.000Z",
              version: "1.0.0",
              models: [],
              slashCommands: [],
              skills: [],
            })),
            refresh: Effect.die("unused"),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
          textGeneration: {} as HarnessInstance["textGeneration"],
        };
        const changes = yield* PubSub.unbounded<void>();
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const services = yield* Layer.build(
          HarnessRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(
              Layer.succeed(HarnessInstanceRegistry.HarnessInstanceRegistry, {
                getInstance: () => Effect.succeed(instance),
                listInstances: Effect.succeed([instance]),
                listUnavailable: Effect.succeed([]),
                streamChanges: Stream.fromPubSub(changes),
                subscribeChanges: PubSub.subscribe(changes),
              }),
            ),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "xcode-harness-registry-label-" }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));
        const registry = yield* HarnessRegistry.HarnessRegistry.pipe(Effect.provide(services));
        const relabelled = yield* registry.streamChanges.pipe(
          Stream.filter((harnesses) => harnesses[0]?.displayName === "Account B"),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        displayName = "Account B";
        yield* PubSub.publish(changes, undefined);
        assert.isTrue(Option.isSome(yield* Fiber.join(relabelled)));
      }),
    );

    it.effect("reports a provider's mode limits, and none where it has no say", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        const limitsOf = (id: HarnessInstanceId) =>
          h.registry.runtimeModeLimits({ instanceId: id, scanCwd: "/workspace" });
        assert.deepEqual(yield* limitsOf(h.first.instance.instanceId), []);
        assert.deepEqual(yield* limitsOf(HarnessInstanceId.make("removed")), []);
        yield* Ref.set(h.instances, [
          {
            ...h.first.instance,
            runtimeModeLimitsForCwd: (cwd) =>
              Effect.succeed(
                cwd === "/workspace" ? [{ mode: "auto", reason: "project-settings" }] : [],
              ),
          },
        ]);
        assert.deepEqual(yield* limitsOf(h.first.instance.instanceId), [
          { mode: "auto", reason: "project-settings" },
        ]);
      }),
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

    it.effect("stamps a rescan whose awaited scan already published the change", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* h.seed("/workspace");
        const ordinary = yield* h.refresh("/workspace", true).pipe(Effect.forkChild);
        const completeOrdinary = yield* h.nextScan("/workspace");
        yield* Queue.offer(h.first.rescans, "/workspace");
        yield* Queue.take(h.first.reports);
        // Let the consumer reach its wait on the running scan.
        yield* TestClock.adjust(0);
        yield* completeOrdinary("hook");
        yield* Fiber.join(ordinary);
        const completeRescan = yield* h.nextScan("/workspace");
        yield* completeRescan("hook");
        yield* h.drainRescans;
        assert.isString(yield* h.rescannedAtOf);
      }),
    );

    it.effect("stamps a rescan that changed only the directory's models", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* h.seed("/workspace");
        yield* Queue.offer(h.first.rescans, "/workspace");
        const complete = yield* h.nextScan("/workspace");
        yield* complete("initial", [
          {
            slug: "vendor/live",
            name: "Live",
            provider: "test",
            isCustom: false,
            capabilities: null,
          },
        ]);
        yield* h.drainRescans;
        assert.isString(yield* h.rescannedAtOf);
      }),
    );

    it.effect("leaves workspaceRescannedAt unset when a rescan changes nothing", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* h.seed("/workspace");
        yield* Queue.offer(h.first.rescans, "/workspace");
        const complete = yield* h.nextScan("/workspace");
        yield* complete("initial");
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["initial"]);
        assert.equal(yield* h.rescannedAtOf, undefined);
      }),
    );

    it.effect("starts no scan for a reported cwd nobody requested", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* Queue.offer(h.first.rescans, "/unrequested");
        // The next scan being the barrier's shows the report started none.
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/unrequested"), undefined);
      }),
    );

    it.effect("rescans after an initial scan in flight when the hook report arrives", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        const initial = yield* h.refresh("/workspace").pipe(Effect.forkChild);
        const completeInitial = yield* h.nextScan("/workspace");
        yield* Queue.offer(h.first.rescans, "/workspace");
        yield* Queue.take(h.first.reports);
        // Let the consumer reach its wait on the running scan.
        yield* TestClock.adjust(0);
        yield* completeInitial("initial");
        // The requesting client's reply is its only copy of the scan, so the rescan must not
        // supersede it.
        const reply = yield* Fiber.join(initial);
        assert.deepEqual(
          reply[0]?.workspaceSnapshots
            ?.find((s) => s.cwd === "/workspace")
            ?.skills?.map((s) => s.name),
          ["initial"],
        );
        const completeRescan = yield* h.nextScan("/workspace");
        yield* completeRescan("hook");
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["hook"]);
      }),
    );

    it.effect("lets a fresh refresh started while a rescan waits keep its own result", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        const initial = yield* h.refresh("/workspace").pipe(Effect.forkChild);
        const completeInitial = yield* h.nextScan("/workspace");
        yield* Queue.offer(h.first.rescans, "/workspace");
        yield* Queue.take(h.first.reports);
        // Let the consumer reach its wait on the running scan.
        yield* TestClock.adjust(0);
        const fresh = yield* h.refresh("/workspace", true).pipe(Effect.forkChild);
        const completeFresh = yield* h.nextScan("/workspace");
        yield* completeInitial("initial");
        yield* completeFresh("fresh");
        yield* Fiber.join(initial);
        const reply = yield* Fiber.join(fresh);
        assert.deepEqual(
          reply[0]?.workspaceSnapshots
            ?.find((s) => s.cwd === "/workspace")
            ?.skills?.map((s) => s.name),
          ["fresh"],
        );
        // The rescan joins the fresh scan, so the next scan started is the barrier's.
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["fresh"]);
      }),
    );

    it.effect("ignores a queued rescan from a replaced instance", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/workspace");
        const replacement = yield* h.makeInstance;
        const rebuilt = yield* h.registry.streamChanges.pipe(
          Stream.filter((harnesses) => harnesses[0]?.workspaceSnapshots === undefined),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Ref.set(h.instances, [replacement.instance]);
        yield* PubSub.publish(h.changes, undefined);
        yield* Fiber.join(rebuilt);
        yield* h.seed("/workspace");
        yield* h.seed("/barrier");
        // The forwarder pulls the second report only after queueing the first.
        yield* Queue.offerAll(h.first.rescans, ["/workspace", "/workspace"]);
        yield* Queue.take(h.first.reports);
        yield* Queue.take(h.first.reports);
        yield* Queue.offer(replacement.rescans, "/barrier");
        // A scan started for the stale report would come before the barrier's.
        const completeBarrier = yield* h.nextScan("/barrier");
        yield* completeBarrier("barrier");
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["initial"]);
      }),
    );

    it.effect("scans scanCwd and keys the workspace snapshot by cwd", () =>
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
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("publishes workspace skills while machine health is in error", () =>
      Effect.gen(function* () {
        const driver = HarnessDriverKind.make("codex");
        const instanceId = HarnessInstanceId.make("codex");
        const healthyHarness = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [COMPACT_SLASH_COMMAND],
          skills: [],
        } as const satisfies ServerHarness;
        const unhealthyHarness = {
          ...healthyHarness,
          status: "error",
          auth: { status: "unknown" },
          message: "Codex app-server provider probe failed: unauthorized (401).",
          slashCommands: [],
        } as const satisfies ServerHarness;
        const firstSkills = [{ name: "first", path: "/workspace/first/SKILL.md", enabled: true }];
        const laterSkills = [{ name: "later", path: "/workspace/later/SKILL.md", enabled: true }];
        const scanResult = yield* Ref.make<HarnessWorkspaceSnapshot>({
          ...healthyHarness,
          skills: firstSkills,
        });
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
            getSnapshot: Effect.succeed(unhealthyHarness),
            refresh: Effect.succeed(unhealthyHarness),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          snapshotForCwd: () => Ref.get(scanResult),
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
                prefix: "xcode-harness-registry-unhealthy-workspace-",
              }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* HarnessRegistry.HarnessRegistry;
          const workspaceOf = Effect.map(
            registry.getHarnesses,
            (harnesses) => harnesses[0]?.workspaceSnapshots?.[0],
          );
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          assert.deepStrictEqual((yield* workspaceOf)?.slashCommands, [COMPACT_SLASH_COMMAND]);

          yield* TestClock.adjust(HARNESS_WORKSPACE_SNAPSHOT_TTL_MS);
          yield* Ref.set(scanResult, { ...unhealthyHarness, skills: laterSkills });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          const unhealthy = yield* workspaceOf;
          assert.deepStrictEqual(unhealthy?.skills, laterSkills);
          assert.deepStrictEqual(unhealthy?.slashCommands, [COMPACT_SLASH_COMMAND]);
          assert.strictEqual(unhealthy?.slashCommandsPending, true);
          const harness = (yield* registry.getHarnesses)[0];
          assert.strictEqual(harness?.status, "error");
          assert.strictEqual(harness?.message, unhealthyHarness.message);

          yield* Ref.set(scanResult, { ...unhealthyHarness, skills: [] });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          assert.deepStrictEqual((yield* workspaceOf)?.skills, []);

          const discoveredCommand = { name: "review", description: "Review changes" };
          yield* Ref.set(scanResult, {
            ...unhealthyHarness,
            slashCommands: [discoveredCommand],
            slashCommandsPending: false,
          });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          const discovered = yield* workspaceOf;
          assert.deepStrictEqual(discovered?.slashCommands, [discoveredCommand]);
          assert.strictEqual(discovered?.slashCommandsPending, undefined);

          yield* TestClock.adjust(HARNESS_WORKSPACE_SNAPSHOT_TTL_MS);
          yield* Ref.set(scanResult, { ...healthyHarness, skills: laterSkills });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          const recovered = yield* workspaceOf;
          assert.deepStrictEqual(recovered?.skills, laterSkills);
          assert.deepStrictEqual(recovered?.slashCommands, [COMPACT_SLASH_COMMAND]);
          assert.strictEqual(recovered?.slashCommandsPending, undefined);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("rescans a folder whose model catalog could not be read before its TTL", () =>
      Effect.gen(function* () {
        const driver = HarnessDriverKind.make("opencode");
        const instanceId = HarnessInstanceId.make("opencode");
        const machineModel = {
          slug: "opencode/big-pickle",
          name: "Big Pickle",
          provider: "test",
          isCustom: false,
          capabilities: null,
        } satisfies ServerHarness["models"][number];
        const projectModel = { ...machineModel, slug: "uni/medium-gpt", name: "Medium GPT" };
        const harness = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "2.0.0",
          models: [machineModel],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerHarness;
        const machineHarness = yield* Ref.make<ServerHarness>(harness);
        const scanResult = yield* Ref.make<HarnessWorkspaceSnapshot>({
          ...harness,
          slashCommandsPending: false,
          workspaceModelsPending: true,
        });
        const instance: HarnessInstance = {
          instanceId,
          driverKind: driver,
          continuationIdentity: {
            driverKind: driver,
            continuationKey: "opencode:instance:opencode",
          },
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
            getSnapshot: Ref.get(machineHarness),
            refresh: Ref.get(machineHarness),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          snapshotForCwd: () => Ref.get(scanResult),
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
                prefix: "xcode-harness-registry-pending-workspace-models-",
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* HarnessRegistry.HarnessRegistry;
          const workspaceOf = Effect.map(
            registry.getHarnesses,
            (harnesses) => harnesses[0]?.workspaceSnapshots?.[0],
          );
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/project" });
          const unread = yield* workspaceOf;
          assert.strictEqual(unread?.models, undefined);
          assert.strictEqual(unread?.modelsPending, true);

          const workspaceModels = [machineModel, projectModel];
          yield* Ref.set(scanResult, { ...harness, slashCommandsPending: false, workspaceModels });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/project" });
          const recovered = yield* workspaceOf;
          assert.deepStrictEqual(recovered?.models, workspaceModels);
          assert.strictEqual(recovered?.modelsPending, undefined);

          // A fresh refresh whose machine models change still publishes the folder read it ran.
          const addedModel = { ...machineModel, slug: "opencode/new", name: "New" };
          const nextWorkspaceModels = [machineModel, addedModel, projectModel];
          yield* Ref.set(machineHarness, { ...harness, models: [machineModel, addedModel] });
          yield* Ref.set(scanResult, {
            ...harness,
            slashCommandsPending: false,
            workspaceModels: nextWorkspaceModels,
          });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/project", fresh: true });
          const rescanned = yield* workspaceOf;
          assert.deepStrictEqual(rescanned?.models, nextWorkspaceModels);
          assert.strictEqual(rescanned?.modelsPending, undefined);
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
        const probeStarted = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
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
              getSnapshot: Effect.succeed(harness),
              refresh: Effect.gen(function* () {
                yield* Ref.update(refreshCalls, (count) => count + 1);
                yield* Deferred.succeed(probeStarted, undefined);
                yield* Deferred.await(releaseProbe);
                return harness;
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
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          HarnessRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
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
          expect(yield* Fiber.join(first)).toEqual([expect.objectContaining(harness)]);
          expect(yield* Fiber.join(second)).toEqual([expect.objectContaining(harness)]);
          assert.strictEqual(yield* Ref.get(refreshCalls), 1);

          yield* registry.refresh();
          assert.strictEqual(yield* Ref.get(refreshCalls), 2);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("ignores a probe from an instance that settings replaced mid-refresh", () =>
      Effect.gen(function* () {
        const scenario = Effect.fn(function* (
          probeFails: boolean,
          run: (
            registry: HarnessRegistry.HarnessRegistry["Service"],
          ) => Effect.Effect<ReadonlyArray<ServerHarness>>,
        ) {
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
            version: "2.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerHarness;
          const retiredProbe = {
            ...harness,
            status: "error",
            installed: false,
            version: "1.0.0",
            message: "Codex CLI is not installed.",
          } as const satisfies ServerHarness;
          const probeStarted = yield* Deferred.make<void>();
          const releaseProbe = yield* Deferred.make<void>();
          const makeInstance = (snapshot: ServerHarness, refresh: Effect.Effect<void>) =>
            ({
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
                getSnapshot: Effect.succeed(snapshot),
                refresh: Effect.as(refresh, snapshot),
                streamChanges: Stream.empty,
                applyUsageLimits: () => Effect.void,
              },
              orchestrationAdapter: {} as HarnessInstance["orchestrationAdapter"],
              textGeneration: {} as HarnessInstance["textGeneration"],
            }) satisfies HarnessInstance;
          const retiredInstance = makeInstance(
            retiredProbe,
            Deferred.succeed(probeStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseProbe)),
              Effect.andThen(probeFails ? Effect.die(new Error("probe failed")) : Effect.void),
            ),
          );
          const rebuiltInstance = makeInstance(harness, Effect.void);
          const instances = yield* Ref.make<ReadonlyArray<HarnessInstance>>([retiredInstance]);
          const changes = yield* PubSub.unbounded<void>();
          const instanceRegistryLayer = Layer.succeed(
            HarnessInstanceRegistry.HarnessInstanceRegistry,
            {
              getInstance: (requestedId) =>
                Ref.get(instances).pipe(
                  Effect.map((current) =>
                    current.find((instance) => instance.instanceId === requestedId),
                  ),
                ),
              listInstances: Ref.get(instances),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: PubSub.subscribe(changes),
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
                  prefix: "xcode-harness-registry-retired-refresh-",
                }),
              ),
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ).pipe(Scope.provide(scope));

          return yield* Effect.gen(function* () {
            const registry = yield* HarnessRegistry.HarnessRegistry;
            const rebuiltPublished = yield* Stream.toPull(
              registry.streamChanges.pipe(
                Stream.filter((harnesses) => harnesses[0]?.version === harness.version),
              ),
            );
            const refresh = yield* run(registry).pipe(Effect.forkChild);
            yield* Deferred.await(probeStarted);
            yield* Ref.set(instances, [rebuiltInstance]);
            yield* PubSub.publish(changes, undefined);
            yield* rebuiltPublished;
            yield* Deferred.succeed(releaseProbe, undefined);
            return {
              harness,
              result: yield* Fiber.join(refresh),
              harnesses: yield* registry.getHarnesses,
            };
          }).pipe(Effect.provide(runtimeServices));
        });
        const driver = HarnessDriverKind.make("codex");
        const instanceId = HarnessInstanceId.make("codex");

        const manual = yield* scenario(false, (registry) => registry.refresh());
        expect(manual.result).toEqual([expect.objectContaining(manual.harness)]);
        expect(manual.harnesses).toEqual([expect.objectContaining(manual.harness)]);

        // Neither the retired probe's failure nor its cached row can stand in for the replacement.
        for (const probeFails of [true, false]) {
          const afterUpdate = yield* scenario(probeFails, (registry) =>
            registry.refreshAfterUpdate(driver, instanceId),
          );
          expect(afterUpdate.result).toEqual([]);
          expect(afterUpdate.harnesses).toEqual([expect.objectContaining(afterUpdate.harness)]);
        }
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

    it.effect("persists the merged snapshot when a live update has empty models", () =>
      Effect.gen(function* () {
        const cursorDriver = HarnessDriverKind.make("cursor");
        const cursorInstanceId = HarnessInstanceId.make("cursor");
        const initialHarness = {
          instanceId: cursorInstanceId,
          driver: cursorDriver,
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
                ],
              }),
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerHarness;
        const refreshedHarness = {
          ...initialHarness,
          status: "warning",
          checkedAt: "2026-04-14T00:01:00.000Z",
          models: [],
        } satisfies ServerHarness;
        const changes = yield* PubSub.unbounded<ServerHarness>();
        const instance = {
          instanceId: cursorInstanceId,
          driverKind: cursorDriver,
          continuationIdentity: {
            driverKind: cursorDriver,
            continuationKey: "cursor:instance:cursor",
          },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyHarnessMaintenanceCapabilities({
                  harness: cursorDriver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(initialHarness),
            refresh: Effect.succeed(refreshedHarness),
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
              Effect.succeed(instanceId === cursorInstanceId ? instance : undefined),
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
                prefix: "xcode-harness-registry-merged-persist-",
              }),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* HarnessRegistry.HarnessRegistry;
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveHarnessStatusCachePath({
            cacheDir: config.harnessStatusCacheDir,
            instanceId: cursorInstanceId,
          });

          assert.deepStrictEqual((yield* registry.getHarnesses)[0]?.models, [
            ...initialHarness.models,
          ]);
          const persisted = yield* awaitPersistedHarness(registry, refreshedHarness.checkedAt);
          yield* PubSub.publish(changes, refreshedHarness);
          yield* Fiber.join(persisted);
          const cachedHarness = yield* readHarnessStatusCache(filePath);

          assert.deepStrictEqual(
            cachedHarness,
            withBundledCompatibility({
              ...refreshedHarness,
              models: [...initialHarness.models],
              modelsRetained: true,
            }),
          );
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("streams the terminal update state when it lands during a slow cache write", () =>
      Effect.gen(function* () {
        const claudeDriver = HarnessDriverKind.make("claude");
        const claudeInstanceId = HarnessInstanceId.make("claude");
        const initialHarness = {
          instanceId: claudeInstanceId,
          driver: claudeDriver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "2.1.300",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerHarness;
        const verifyingHarness = { ...initialHarness, checkedAt: "2026-04-14T00:01:00.000Z" };
        const laterHarness = { ...initialHarness, checkedAt: "2026-04-14T00:02:00.000Z" };
        const changes = yield* PubSub.unbounded<ServerHarness>();
        const instance = {
          instanceId: claudeInstanceId,
          driverKind: claudeDriver,
          continuationIdentity: {
            driverKind: claudeDriver,
            continuationKey: "claude:instance:claude",
          },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyHarnessMaintenanceCapabilities({
                  harness: claudeDriver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(initialHarness),
            refresh: Effect.succeed(initialHarness),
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
              Effect.succeed(instanceId === claudeInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          },
        );
        const writeStarted = yield* Deferred.make<void>();
        const releaseWrite = yield* Deferred.make<void>();
        const gatedCachePath = yield* Ref.make<string | undefined>(undefined);
        const layerGatedFileSystem = Layer.effect(
          FileSystem.FileSystem,
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            return {
              ...fileSystem,
              rename: (from, to) =>
                Ref.modify(gatedCachePath, (path) =>
                  path === to ? [true, undefined] : [false, path],
                ).pipe(
                  Effect.flatMap((gated) =>
                    gated
                      ? Deferred.succeed(writeStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseWrite)),
                        )
                      : Effect.void,
                  ),
                  Effect.andThen(fileSystem.rename(from, to)),
                ),
            } satisfies FileSystem.FileSystem;
          }),
        ).pipe(Layer.provide(NodeServices.layer));
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          HarnessRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "xcode-harness-registry-update-state-race-",
              }),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(layerGatedFileSystem),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* HarnessRegistry.HarnessRegistry;
          const config = yield* ServerConfig.ServerConfig;
          const running = {
            status: "running",
            startedAt: "2026-04-14T00:00:30.000Z",
            finishedAt: null,
            message: "Verifying the installed version",
            output: null,
          } as const;
          const unchanged = {
            ...running,
            status: "unchanged",
            finishedAt: "2026-04-14T00:01:30.000Z",
            message:
              "Update command completed, but X Code still detects an outdated provider version.",
          } as const;
          yield* registry.setHarnessMaintenanceActionState({
            instanceId: claudeInstanceId,
            action: "update",
            state: running,
          });
          const streamed = yield* registry.streamChanges.pipe(
            Stream.takeUntil((harnesses) =>
              harnesses.some((harness) => harness.checkedAt === laterHarness.checkedAt),
            ),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          );

          yield* Ref.set(
            gatedCachePath,
            yield* resolveHarnessStatusCachePath({
              cacheDir: config.harnessStatusCacheDir,
              instanceId: claudeInstanceId,
            }),
          );
          yield* PubSub.publish(changes, verifyingHarness);
          yield* Deferred.await(writeStarted);
          yield* registry.setHarnessMaintenanceActionState({
            instanceId: claudeInstanceId,
            action: "update",
            state: unchanged,
          });
          yield* Deferred.succeed(releaseWrite, undefined);
          // The snapshot stream is consumed in order, so this lands after the slow write publishes.
          yield* PubSub.publish(changes, laterHarness);

          const updateStateOf = (harnesses: ReadonlyArray<ServerHarness> | undefined) =>
            harnesses?.find((harness) => harness.instanceId === claudeInstanceId)?.updateState;
          const beforeLater = (yield* Fiber.join(streamed)).slice(0, -1);
          assert.deepStrictEqual(updateStateOf(yield* registry.getHarnesses), unchanged);
          assert.deepStrictEqual(
            updateStateOf(beforeLater.at(-1)),
            unchanged,
            "the last streamed providers before the next snapshot should carry the terminal update state",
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
        { status: "failed", advisory: "current", retired: true },
        { status: "unchanged", advisory: "behind_latest", retired: false },
        { status: "failed", advisory: "behind_latest", retired: false },
        // The probe publishes `unknown` until the latest-version check lands.
        { status: "unchanged", advisory: "unknown", retired: false },
        { status: "queued", advisory: "current", retired: false },
        { status: "running", advisory: "current", retired: false },
        { status: "succeeded", advisory: "current", retired: false },
        { status: "failed", advisory: "unknown", retired: false },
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
                instanceId,
                action: "update",
                state,
              });
              yield* Ref.set(snapshot, codexUpdateSnapshot(advisory));

              const [refreshed] = yield* registry.refresh(HarnessDriverKind.make("codex"));

              expect(refreshed?.updateState).toEqual(retired ? undefined : state);
            }).pipe(Effect.provide(runtimeServices));
          }),
      );

      it.effect.each(["failed", "unchanged"] as const)(
        "keeps a %s recommended-version install after a current refresh",
        (status) =>
          Effect.gen(function* () {
            const snapshot = yield* Ref.make<ServerHarness>(codexUpdateSnapshot("current"));
            const runtimeServices = yield* buildRegistryOverSnapshot(snapshot);
            yield* Effect.gen(function* () {
              const registry = yield* HarnessRegistry.HarnessRegistry;
              const state = makeUpdateState(status);
              const input = {
                instanceId,
                action: "update" as const,
                state,
                targetVersion: "0.9.0",
              };
              yield* registry.setHarnessMaintenanceActionState(input);
              const [refreshed] = yield* registry.refresh(HarnessDriverKind.make("codex"));
              expect(refreshed?.updateState).toEqual(state);
            }).pipe(Effect.provide(runtimeServices));
          }),
      );
    });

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

    it.effect("includes unavailable instance snapshots in getHarnesses", () =>
      Effect.gen(function* () {
        const serverSettings = yield* makeMutableServerSettingsService(
          decodeServerSettings(
            deepMerge(encodedDefaultServerSettings, {
              harnessInstances: {
                ...disabledDefaultSlots("codex", "claudeAgent", "cursor", "opencode"),
                grok_work: { driver: "grok", enabled: true, config: { binaryPath: "/opt/grok" } },
                ghost_main: {
                  driver: "ghostDriver",
                  displayName: "A fork-only driver we don't ship",
                  enabled: false,
                  config: { arbitrary: "payload" },
                },
              } as unknown as (typeof ServerSettings.Encoded)["harnessInstances"],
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

    const startupSettings = (instanceId?: string) =>
      decodeServerSettings({
        ...encodedDefaultServerSettings,
        harnessInstances: {
          ...disabledDefaultSlots(
            "codex",
            "claudeAgent",
            "cursor",
            "grok",
            "opencode",
            "antigravity",
            "pi",
            "muse",
          ),
          ...(instanceId ? { [instanceId]: { driver: "ghostDriver" } } : {}),
        },
      });

    const hydrateDuringSettingsChange = Effect.fnUntraced(function* (input: {
      seed: ContractServerSettings;
      saved: ContractServerSettings;
      current: ContractServerSettings;
      failCurrentRead?: boolean;
    }) {
      const changes = yield* PubSub.unbounded<ContractServerSettings | undefined>();
      const consume = yield* Deferred.make<void>();
      const drained: Array<Deferred.Deferred<void>> = [];
      let readSeed = true;
      let failCurrentRead = false;
      const settings = yield* makeMutableServerSettingsService(input.current);
      const serverSettings = {
        ...settings,
        getSettings: Effect.suspend(() => {
          if (!readSeed) {
            readSeed = true;
            return PubSub.publish(changes, input.saved).pipe(Effect.as(input.seed));
          }
          return failCurrentRead
            ? Effect.fail(
                new ServerSettingsError({
                  settingsPath: "<memory>",
                  operation: "read-secret",
                  cause: new Error("secret materialization failed"),
                }),
              )
            : settings.getSettings;
        }),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const done = yield* Deferred.make<void>();
          drained.push(done);
          // The terminal marker acknowledges preceding reconciles, including no-op/failed reads.
          return Stream.fromEffectRepeat(
            Deferred.await(consume).pipe(Effect.andThen(PubSub.take(subscription))),
          ).pipe(
            Stream.takeWhile((next): next is ContractServerSettings => next !== undefined),
            Stream.ensuring(Deferred.succeed(done, undefined)),
          );
        }),
      } satisfies ServerSettingsModule.ServerSettingsService["Service"];
      const dependencies = yield* Layer.build(
        Layer.mergeAll(
          AntigravityInstallation.AntigravityInstallation.layer,
          ServerSecretStore.layer,
          OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
        ).pipe(
          Layer.provideMerge(
            Layer.succeed(ServerSettingsModule.ServerSettingsService, serverSettings),
          ),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "xcode-harness-registry-" }),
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
          Layer.provideMerge(ResetCreditCoordinator.layerTest),
          Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
        ),
      );
      readSeed = false;
      const services = yield* Layer.build(
        HarnessInstanceRegistryHydration.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              PortScanner.layerTest,
              HarnessInstallationGate.layer,
              SqlitePersistence.layerMemory,
            ),
          ),
        ),
      ).pipe(Effect.provide(dependencies));
      failCurrentRead = input.failCurrentRead ?? false;
      yield* PubSub.publish(changes, undefined);
      yield* Deferred.succeed(consume, undefined);
      yield* Effect.forEach(drained, Deferred.await);
      const registry = yield* HarnessInstanceRegistry.HarnessInstanceRegistry.pipe(
        Effect.provide(services),
      );
      return (yield* registry.listUnavailable).map(
        (harness): string | undefined => harness.instanceId,
      );
    });

    it.effect("applies a settings change saved while the provider registry starts", () =>
      Effect.gen(function* () {
        const saved = startupSettings("ghost_late");
        const unavailable = yield* hydrateDuringSettingsChange({
          seed: startupSettings(),
          saved,
          current: saved,
        });
        assert.include(unavailable, "ghost_late");
      }),
    );

    it.effect("does not apply a queued settings change older than the registry seed", () =>
      Effect.gen(function* () {
        const seed = startupSettings("ghost_current");
        const unavailable = yield* hydrateDuringSettingsChange({
          seed,
          saved: startupSettings("ghost_stale"),
          current: seed,
        });
        assert.include(unavailable, "ghost_current");
        assert.notInclude(unavailable, "ghost_stale");
      }),
    );

    it.effect(
      "retains the newer registry seed when a queued stale change cannot read current settings",
      () =>
        Effect.gen(function* () {
          const seed = startupSettings("ghost_current");
          const unavailable = yield* hydrateDuringSettingsChange({
            seed,
            saved: startupSettings("ghost_stale"),
            current: seed,
            failCurrentRead: true,
          });
          assert.include(unavailable, "ghost_current");
          assert.notInclude(unavailable, "ghost_stale");
        }),
    );
  });

  describe("checkClaudeHarnessStatus", () => {
    it.effect("drops a retired gateway model when the surviving model is configured manually", () =>
      Effect.gen(function* () {
        const surviving = { value: "gateway/current", displayName: "Current", description: "" };
        const retired = { value: "gateway/retired", displayName: "Retired", description: "" };
        const settings = {
          ...defaultClaudeSettings,
          customModels: [{ slug: surviving.value, name: "My current model" }],
        };
        const environment = {
          ANTHROPIC_BASE_URL: "https://gateway.example",
          CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
        };
        const before = yield* checkClaudeHarnessStatus(
          settings,
          claudeCapabilities({ models: [surviving, retired] }),
          environment,
        );
        const after = yield* checkClaudeHarnessStatus(
          settings,
          claudeCapabilities({ models: [surviving] }),
          environment,
        );
        const instanceId = HarnessInstanceId.make("claudeAgent");
        const driver = HarnessDriverKind.make("claudeAgent");
        const visible = HarnessRegistry.mergeHarnessSnapshot(
          { ...before, instanceId, driver },
          { ...after, instanceId, driver },
        );
        assert.include(
          before.models.map((model) => model.slug),
          retired.value,
        );
        assert.deepStrictEqual(
          visible.models
            .filter((model) => model.slug.startsWith("gateway/"))
            .map((model) => model.slug),
          [surviving.value],
        );
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "2.1.332\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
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

    it.effect("does not let a lazy mise shim install Claude during a status check (#33415)", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "xcode-fake-mise-claude-" });
        const installMarker = path.join(directory, "installed");
        const binaryPath = path.join(directory, "claude");
        // A `lazy = true` mise shim downloads and installs the tool unless MISE_OFFLINE is set.
        yield* fs.writeFileString(
          binaryPath,
          [
            `#!/bin/sh`,
            `case "$MISE_OFFLINE" in`,
            `  1|true) cat >&2 <<'EOF'`,
            `mise WARN  Failed to resolve tool version list for claude: [/home/u/.config/mise/config.toml] claude@latest: no versions found for claude`,
            `mise ERROR Failed to install aqua:anthropics/claude-code@latest: no versions found for claude`,
            `mise ERROR Version: 2026.11.5 linux-x64 (2026-11-09)`,
            `mise ERROR Run with --verbose or MISE_VERBOSE=1 for more information`,
            `EOF`,
            `  exit 1 ;;`,
            `esac`,
            `touch "${installMarker}"`,
            `echo "2.1.0 (Claude Code)"`,
          ].join("\n"),
        );
        yield* fs.chmod(binaryPath, 0o755);
        const { MISE_OFFLINE: _, ...environment } = process.env;

        const status = yield* checkClaudeHarnessStatus(
          { ...defaultClaudeSettings, binaryPath },
          claudeCapabilities(),
          environment,
        );

        assert.isFalse(
          yield* fs.exists(installMarker),
          "the Claude --version status probe let mise install Claude",
        );
        assert.isNull(status.version, "mise's own version is not Claude's");
      }),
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
      {
        name: "its own home path",
        homePath: "/srv/claude-personal",
        environment: { ANTHROPIC_BASE_URL: "" },
        configDir: "/srv/claude-personal",
      },
      {
        name: "an inherited CLAUDE_CONFIG_DIR",
        homePath: "",
        environment: { ANTHROPIC_BASE_URL: "", CLAUDE_CONFIG_DIR: "/srv/claude-work" },
        configDir: "/srv/claude-work",
      },
      {
        name: "the default config dir",
        homePath: "",
        environment: { ANTHROPIC_BASE_URL: "" },
        configDir: undefined,
      },
    ])(
      "tells a logged-out instance on $name where to sign in",
      ({ homePath, environment, configDir }) =>
        Effect.gen(function* () {
          const status = yield* checkClaudeHarnessStatus(
            { ...defaultClaudeSettings, homePath },
            claudeCapabilities({
              tokenSource: "none",
              apiKeySource: "none",
              apiProvider: "firstParty",
            }),
            environment,
          );
          assert.strictEqual(status.auth.status, "unauthenticated");
          if (configDir === undefined) {
            assert.strictEqual(
              status.message,
              "Claude Code is not authenticated. Run `claude auth login` and try again.",
            );
          } else {
            // A home path is resolved to a native path; an inherited value is kept literal.
            const expected = homePath ? (yield* Path.Path).resolve(configDir) : configDir;
            assert.include(
              status.message ?? "",
              `CLAUDE_CONFIG_DIR set to ${JSON.stringify(expected)}`,
              "a bare `claude auth login` signs in ~/.claude, not this instance's config dir",
            );
          }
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

    it.effect("tells a logged-out CLI which models need a Claude Code update", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeHarnessStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          { ANTHROPIC_BASE_URL: "" },
          undefined,
          {
            models: [
              {
                model: {
                  slug: "claude-next",
                  name: "Next",
                  provider: "test",
                  isCustom: false,
                  capabilities: null,
                },
                runtime: {},
                compatibility: { minVersion: "1.1.0" },
              },
            ],
          },
        );
        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.deepStrictEqual(status.updateRequiredModels, [
          { slug: "claude-next", name: "Next", minVersion: "1.1.0" },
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

    it.effect.each([
      {
        settings: { env: { ANTHROPIC_BASE_URL: "https://hub.example.ts.net:8317" } },
        baseUrl: "https://api.anthropic.com",
        type: "customEndpoint",
        label: "Custom API endpoint",
      },
      {
        settings: { env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } },
        baseUrl: "https://proxy.example",
        type: "apiKey",
        label: "Claude API Key",
      },
      {
        settings: {},
        baseUrl: "https://proxy.example",
        type: "customEndpoint",
        label: "Custom API endpoint",
      },
    ])(
      "uses the settings endpoint before the process endpoint: $type / $baseUrl",
      ({ settings, baseUrl, type, label }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const configDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "xcode-claude-settings-",
          });
          yield* fileSystem.writeFileString(
            path.join(configDir, "settings.json"),
            JSON.stringify(settings),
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
              apiProvider: "firstParty",
            }),
            { ANTHROPIC_BASE_URL: baseUrl },
            stateDir,
          );
          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.type, type);
          assert.strictEqual(status.auth.label, label);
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
      "https://api.anthropic.com",
      "https://api.anthropic.com:443",
      "https://api.anthropic.com:8443",
      "openrouter.ai/api",
      "localhost:8080",
      "ftp://proxy.example",
    ])("keeps Claude logged out when the instance endpoint is %s", (baseUrl) =>
      Effect.gen(function* () {
        const environment = yield* mergeHarnessInstanceEnvironment(
          [{ name: "ANTHROPIC_BASE_URL", value: baseUrl, sensitive: false }],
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
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.label, "Claude API Key");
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

    it.effect("advertises Ultracode as a toggle on custom models", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeHarnessStatus(
          {
            ...defaultClaudeSettings,
            customModels: [
              {
                slug: "claude-custom-tuned",
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Reasoning",
                      type: "select",
                      options: [
                        { id: "high", label: "High", isDefault: true },
                        { id: "ultracode", label: "Ultracode" },
                      ],
                    },
                  ],
                },
              },
            ],
          },
          claudeCapabilities(),
        );
        const custom = status.models.find((model) => model.slug === "claude-custom-tuned");
        assert.deepStrictEqual(
          custom?.capabilities?.optionDescriptors?.map((descriptor) =>
            descriptor.type === "select"
              ? `${descriptor.id}:${descriptor.options.map((option) => option.id).join("|")}`
              : `${descriptor.id}:${descriptor.type}`,
          ),
          ["effort:high|xhigh", "ultracode:boolean"],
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
  });
});
