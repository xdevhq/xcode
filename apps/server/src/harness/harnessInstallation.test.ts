import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { HarnessDriverKind, HarnessInstanceId, type HarnessInstallState } from "@xcode/contracts";
import * as HostProcess from "@xcode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { HarnessDriverError } from "@xcode/harness-core/server/errors";
import type { HarnessInstance } from "@xcode/harness-core/server/driver";
import * as HarnessInstallation from "./harnessInstallation.ts";
import * as HarnessInstanceRegistry from "./HarnessInstanceRegistry.ts";
import * as HarnessRegistry from "./HarnessRegistry.ts";
import * as HarnessRegistryMock from "./testUtils/harnessRegistryMock.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";

const instanceId = HarnessInstanceId.make("antigravity");
const driver = HarnessDriverKind.make("antigravity");
const state: HarnessInstallState = {
  driver,
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  canRemove: false,
  message: null,
};

function instance(kind = driver, id = instanceId): HarnessInstance {
  return {
    instanceId: id,
    driverKind: kind,
    enabled: false,
    displayName: undefined,
    continuationIdentity: { driverKind: kind, continuationKey: instanceId },
    get orchestrationAdapter(): never {
      throw new Error("Installation must not start a provider session.");
    },
    get snapshot(): never {
      throw new Error("Installation routing must not probe the provider.");
    },
    get textGeneration(): never {
      throw new Error("Installation must not generate text.");
    },
  };
}

const makeHarness = Effect.fn("harnessInstallation.test.makeHarness")(function* (
  input: {
    instance?: HarnessInstance;
    settings?: Parameters<typeof ServerSettings.layerTest>[0];
    /** The states an install passes through, whoever started it. */
    installStates?: ReadonlyArray<HarnessInstallState>;
    /** A managed Antigravity runtime is on disk. */
    managedRuntime?: boolean;
    /** A compatible `agy` resolves on PATH. */
    agyOnPath?: boolean;
    /** Operation ids the vendor service owns. */
    vendorOperations?: ReadonlyArray<string>;
    /** The vendor service's current phase. */
    vendorPhase?: HarnessInstallState["phase"] | undefined;
  } = {},
) {
  const calls: string[] = [];
  const vendorStarts: VendorCliInstallation.VendorCliInstallInput[] = [];
  const observed = yield* Deferred.make<void>();
  let protectedPaths: ReadonlyArray<string> = [];
  const configured = input.instance ?? instance();
  const installationInfra = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "xcode-harness-install-route-test-" }),
    ModelManifest.layerTest,
    Layer.succeed(HostProcess.Environment, {}),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Installation routing tests must not make HTTP requests.")),
    ),
    NodeCrypto.layer,
  );
  const dependencies = Layer.mergeAll(
    ServerSettings.layerTest(input.settings),
    Layer.effect(
      HarnessInstanceRegistry.HarnessInstanceRegistry,
      Effect.gen(function* () {
        const changes = yield* PubSub.unbounded<void>();
        return HarnessInstanceRegistry.HarnessInstanceRegistry.of({
          getInstance: (id) =>
            Effect.succeed(id === configured.instanceId ? configured : undefined),
          listInstances: Effect.succeed([configured]),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: PubSub.subscribe(changes),
        });
      }),
    ),
    Layer.effect(
      HarnessRegistry.HarnessRegistry,
      Effect.gen(function* () {
        const registry = yield* HarnessRegistry.HarnessRegistry;
        return HarnessRegistry.HarnessRegistry.of({
          ...registry,
          refreshInstance: () =>
            Effect.sync(() => {
              calls.push("refresh");
              return [];
            }),
        });
      }),
    ).pipe(Layer.provide(HarnessRegistryMock.layer())),
    Layer.succeed(
      VendorCliInstallation.VendorCliInstallation,
      VendorCliInstallation.VendorCliInstallation.of({
        start: (installInput) =>
          Effect.sync(() => {
            calls.push(`vendor-start:${installInput.driver}`);
            vendorStarts.push(installInput);
            return { ...state, driver: HarnessDriverKind.make(installInput.driver) };
          }),
        cancel: (vendorDriver, operationId) =>
          input.vendorOperations?.includes(operationId)
            ? Effect.sync(() => {
                calls.push(`vendor-cancel:${vendorDriver}`);
                return { ...state, driver: HarnessDriverKind.make(vendorDriver) };
              })
            : Effect.fail(
                new VendorCliInstallation.VendorCliInstallationError({
                  driver: vendorDriver,
                  operation: "cancel",
                  detail: "This installation is no longer current.",
                }),
              ),
        state: (vendorDriver) =>
          Effect.succeed({
            ...state,
            driver: HarnessDriverKind.make(vendorDriver),
            phase: input.vendorPhase ?? "idle",
          }),
        changes: (vendorDriver) =>
          Stream.succeed({ ...state, driver: HarnessDriverKind.make(vendorDriver) }),
      }),
    ),
    Layer.effect(
      CodexInstallation.CodexInstallation,
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const base = yield* CodexInstallation.makeCodexInstallation({ baseDir: config.baseDir });
        return CodexInstallation.CodexInstallation.of({
          ...base,
          start: Effect.sync(() => {
            calls.push("codex-start");
            return { ...state, driver: HarnessDriverKind.make("codex") };
          }),
          state: Effect.succeed({ ...state, driver: HarnessDriverKind.make("codex") }),
          changes: Stream.succeed({ ...state, driver: HarnessDriverKind.make("codex") }),
        });
      }),
    ).pipe(Layer.provide(installationInfra)),
    Layer.effect(
      AntigravityInstallation.AntigravityInstallation,
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const base = yield* AntigravityInstallation.makeAntigravityInstallation({
          baseDir: config.baseDir,
          updateChecksEnabled: Effect.succeed(false),
        });
        return AntigravityInstallation.AntigravityInstallation.of({
          ...base,
          supported: true,
          start: Effect.sync(() => {
            calls.push("start");
            return { ...state, operationId: "install-1", phase: "downloading" as const };
          }),
          cancel: () =>
            Effect.sync(() => {
              calls.push("cancel");
              return state;
            }),
          state: Effect.succeed({ ...state, canRemove: input.managedRuntime ?? false }),
          resolveCompatiblePath: () =>
            Effect.succeed(
              input.agyOnPath
                ? {
                    executablePath: "/usr/local/bin/agy",
                    source: "path" as const,
                    version: "1.0.0",
                    managedVersionDirectory: null,
                  }
                : null,
            ),
          // Ends after its last state is handled, so `observed` marks the end of the service's watch.
          changes: Stream.fromIterable(input.installStates ?? [state]).pipe(
            Stream.ensuring(Deferred.succeed(observed, undefined)),
          ),
          remove: (paths) =>
            Effect.sync(() => {
              protectedPaths = paths ?? [];
              calls.push("remove");
            }),
        });
      }),
    ).pipe(Layer.provide(installationInfra)),
  );
  const context = yield* Layer.build(HarnessInstallation.layer.pipe(Layer.provide(dependencies)));
  const router = yield* Effect.service(HarnessInstallation.HarnessInstallation).pipe(
    Effect.provide(context),
  );
  return {
    router,
    calls,
    vendorStarts,
    observed,
    protectedPaths: () => protectedPaths,
  };
});

const installed = (operationId: string, phase: HarnessInstallState["phase"]) => ({
  ...state,
  operationId,
  phase,
  installedVersion: phase === "succeeded" ? "1.5.8" : null,
});

describe("provider installation routing", () => {
  it.effect.each([
    { phase: "succeeded", checkFails: false, expectedChecks: 1 },
    { phase: "succeeded", checkFails: true, expectedChecks: 1 },
    { phase: "cancelled", checkFails: false, expectedChecks: 0 },
  ] as const)(
    "checks account access once after an installation is $phase, checkFails=$checkFails",
    ({ phase, checkFails, expectedChecks }) =>
      Effect.gen(function* () {
        let checks = 0;
        // No client starts this install: the provider update flow runs the installer itself.
        const harness = yield* makeHarness({
          installStates: [
            installed("install-1", "downloading"),
            installed("install-1", phase),
            { ...installed("install-1", phase), version: "1.5.8" },
          ],
          instance: Object.assign(instance(), {
            enabled: true,
            refreshModels: () =>
              Effect.sync(() => {
                checks++;
              }).pipe(
                Effect.andThen(
                  checkFails
                    ? Effect.fail(
                        new HarnessDriverError({
                          driver,
                          instanceId,
                          detail: "Sign in required.",
                        }),
                      )
                    : Effect.void,
                ),
              ),
          }),
        });
        yield* Deferred.await(harness.observed);
        assert.strictEqual(checks, expectedChecks);
        assert.deepEqual(harness.calls, expectedChecks > 0 ? ["refresh"] : []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("protects another instance's binary found through its own PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "xcode-harness-install-route-",
      });
      const binary = platform === "win32" ? "agy-test.exe" : "agy-test";
      const executable = path.join(directory, binary);
      yield* fs.writeFileString(executable, "test");
      yield* fs.chmod(executable, 0o755);
      const other = HarnessInstanceId.make("antigravity-work");
      const harness = yield* makeHarness({
        settings: {
          harnessInstances: {
            [other]: {
              driver,
              config: { binaryPath: binary },
              environment: [{ name: "PATH", value: directory, sensitive: false }],
            },
          },
        },
      });
      yield* harness.router.remove({ instanceId });
      assert.include(harness.protectedPaths(), executable);
      assert.deepEqual(harness.calls, ["remove", "refresh"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { kind: "claudeAgent", config: {}, expected: "vendor-start:claudeAgent" },
    { kind: "claudeAgent", config: { binaryPath: "claude" }, expected: "vendor-start:claudeAgent" },
    { kind: "codex", config: {}, expected: "vendor-start:codex" },
    { kind: "codex", config: { setupMode: "existing" }, expected: "vendor-start:codex" },
    { kind: "codex", config: { setupMode: "managed" }, expected: "codex-start" },
    { kind: "antigravity", config: {}, expected: "vendor-start:antigravity" },
    // Settings' Update and Reinstall keep maintaining a managed runtime that is already there.
    { kind: "antigravity", config: {}, managedRuntime: true, expected: "start" },
    // A runtime the running vendor install's fallback just made does not take the request over.
    {
      kind: "antigravity",
      config: {},
      managedRuntime: true,
      vendorPhase: "downloading",
      expected: "vendor-start:antigravity",
    },
    // Settings' Install managed runtime next to a compatible `agy` on PATH, which the script would keep.
    { kind: "antigravity", config: {}, agyOnPath: true, expected: "start" },
  ] as const)(
    "installs $kind with $config through $expected",
    ({ kind, config, managedRuntime, agyOnPath, vendorPhase, expected }) =>
      Effect.gen(function* () {
        const id = HarnessInstanceId.make(kind);
        const harness = yield* makeHarness({
          managedRuntime: managedRuntime === true,
          agyOnPath: agyOnPath === true,
          vendorPhase,
          instance: instance(HarnessDriverKind.make(kind), id),
          settings: {
            harnessInstances: { [id]: { driver: HarnessDriverKind.make(kind), config } },
          },
        });
        yield* harness.router.start({ instanceId: id });
        assert.deepEqual(harness.calls, [expected]);
        // Only Antigravity has a fallback, and it is the managed runtime.
        assert.strictEqual(
          harness.vendorStarts[0]?.fallback !== undefined,
          expected === "vendor-start:antigravity",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { operationId: "vendor-1", expected: "vendor-cancel:antigravity" },
    { operationId: "install-1", expected: "cancel" },
  ])("cancels Antigravity operation $operationId through $expected", ({ operationId, expected }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ vendorOperations: ["vendor-1"] });
      yield* harness.router.cancel({ instanceId, operationId });
      assert.deepEqual(harness.calls, [expected]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { kind: "claudeAgent", binaryPath: "/opt/claude/bin/claude" },
    { kind: "codex", binaryPath: "~/bin/codex" },
  ])("refuses to install $kind over a custom executable", ({ kind, binaryPath }) =>
    Effect.gen(function* () {
      const id = HarnessInstanceId.make(kind);
      const harness = yield* makeHarness({
        instance: instance(HarnessDriverKind.make(kind), id),
        settings: {
          harnessInstances: {
            [id]: { driver: HarnessDriverKind.make(kind), config: { binaryPath } },
          },
        },
      });
      const error = yield* Effect.flip(harness.router.start({ instanceId: id }));
      assert.include(error.detail, "custom executable");
      assert.deepEqual(harness.calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
