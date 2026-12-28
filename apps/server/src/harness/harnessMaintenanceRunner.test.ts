import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { describe, it, assert } from "@effect/vitest";
import {
  HarnessDriverKind,
  HarnessInstanceId,
  type ServerHarness,
  type ServerHarnessUpdateState,
} from "@xcode/contracts";
import { ServerHarnessUpdateError } from "@xcode/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@xcode/shared/HostProcess";
import { SpawnExecutableResolution } from "@xcode/shared/shell";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Settings from "../serverSettings.ts";
import * as HarnessAutoUpdate from "./HarnessAutoUpdate.ts";
import * as HarnessInstallationGate from "./HarnessInstallationGate.ts";
import * as HarnessRegistry from "./HarnessRegistry.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { machineHasWork, workLease } from "./harnessMaintenanceCommandCoordinator.ts";
import * as HarnessMaintenanceRunner from "./harnessMaintenanceRunner.ts";
import * as HarnessLatestVersions from "@xcode/harness-core/server/HarnessLatestVersions";
import {
  createHarnessVersionAdvisory,
  enrichHarnessSnapshotWithVersionAdvisory,
  makeManualOnlyHarnessMaintenanceCapabilities,
  makeHarnessMaintenanceCapabilities,
  type HarnessMaintenanceCapabilities,
} from "@xcode/harness-core/server/maintenanceResolver";
const isServerHarnessUpdateError = Schema.is(ServerHarnessUpdateError);
class ManagedInstallError extends Schema.TaggedError<ManagedInstallError>()("ManagedInstallError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

const CODEX_DRIVER = HarnessDriverKind.make("codex");
const NATIVE_CLI_DRIVER = HarnessDriverKind.make("nativeCli");
const OPENCODE_DRIVER = HarnessDriverKind.make("opencode");
const CODEX_INSTANCE_ID = HarnessInstanceId.make("codex");
const NATIVE_CLI_INSTANCE_ID = HarnessInstanceId.make("nativeCli");
const OPENCODE_INSTANCE_ID = HarnessInstanceId.make("opencode");
const encoder = new TextEncoder();

// Pin Linux so raw command/args assertions bypass Windows shim resolution.
const layerNonWindowsPlatform = Layer.succeed(HostProcess.Platform, "linux");

function lifecycleFor(harness: HarnessDriverKind): HarnessMaintenanceCapabilities {
  if (harness === NATIVE_CLI_DRIVER) {
    return makeHarnessMaintenanceCapabilities({
      harness,
      packageName: null,
      updateExecutable: "native-agent",
      updateArgs: ["update"],
      updateLockKey: "native-agent",
    });
  }
  return makeHarnessMaintenanceCapabilities({
    harness,
    packageName: harness === OPENCODE_DRIVER ? "opencode-ai" : "@openai/codex",
    updateExecutable: "npm",
    updateArgs:
      harness === OPENCODE_DRIVER
        ? ["install", "-g", "opencode-ai@latest"]
        : ["install", "-g", "@openai/codex@latest"],
    updateLockKey: "npm-global",
  });
}

const baseHarness: ServerHarness = {
  instanceId: CODEX_INSTANCE_ID,
  driver: CODEX_DRIVER,
  enabled: true,
  installed: true,
  version: "0.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const baseNativeCliHarness: ServerHarness = {
  ...baseHarness,
  instanceId: NATIVE_CLI_INSTANCE_ID,
  driver: NATIVE_CLI_DRIVER,
};

const baseOpenCodeHarness: ServerHarness = {
  ...baseHarness,
  instanceId: OPENCODE_INSTANCE_ID,
  driver: OPENCODE_DRIVER,
};

const layerLatestVersionHttpClient = (version: string) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ version }, { headers: { "content-type": "application/json" } }),
        ),
      ),
    ),
  );

function mockHandle(result: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
}) {
  const exitCode =
    result.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout ?? "")),
    stderr: Stream.make(encoder.encode(result.stderr ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function layerMockSpawner(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
    options: { readonly env?: NodeJS.ProcessEnv | undefined },
  ) => {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly code?: number;
    readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
  },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
        readonly options: { readonly env?: NodeJS.ProcessEnv | undefined };
      };
      return Effect.succeed(
        mockHandle(handler(childProcess.command, childProcess.args, childProcess.options)),
      );
    }),
  );
}

function makeRegistry(
  initialHarnesses: ServerHarness | ReadonlyArray<ServerHarness> = baseHarness,
  options?: {
    readonly installedVersionAfterUpdate?: string;
  },
) {
  return Effect.gen(function* () {
    const harnessesRef = yield* Ref.make<ReadonlyArray<ServerHarness>>(
      Array.isArray(initialHarnesses) ? initialHarnesses : [initialHarnesses],
    );
    const updateStatesRef = yield* Ref.make<ReadonlyArray<ServerHarnessUpdateState>>([]);

    const setHarnessMaintenanceActionState = Effect.fn(
      "harnessMaintenanceRunner.test.setHarnessMaintenanceActionState",
    )(function* (input: {
      readonly instanceIds: ReadonlyArray<HarnessInstanceId>;
      readonly action: "update";
      readonly state: ServerHarnessUpdateState | null;
    }) {
      const targetIds = new Set(input.instanceIds);
      const updateState = input.state;
      if (updateState) {
        yield* Ref.update(updateStatesRef, (states) => [...states, updateState]);
      }
      return yield* Ref.updateAndGet(harnessesRef, (harnesses) =>
        harnesses.map((candidate) => {
          if (!targetIds.has(candidate.instanceId)) {
            return candidate;
          }
          if (!updateState) {
            const { updateState: _updateState, ...harnessWithoutUpdateState } = candidate;
            return harnessWithoutUpdateState;
          }
          return {
            ...candidate,
            updateState,
          };
        }),
      );
    });

    const registry: HarnessRegistry.HarnessRegistry["Service"] = {
      getHarnesses: Ref.get(harnessesRef),
      refresh: () => Ref.get(harnessesRef),
      refreshInstance: () => Ref.get(harnessesRef),
      reloadSecretsAndRefresh: () => Ref.get(harnessesRef),
      rebuildMissingAndRefresh: Ref.get(harnessesRef),
      applySecretAndRefresh: () => Ref.get(harnessesRef),
      prepareUpdate: () => Effect.void,
      refreshAfterUpdate: () => {
        const version = options?.installedVersionAfterUpdate;
        if (version === undefined) {
          return Ref.get(harnessesRef);
        }
        return Ref.updateAndGet(harnessesRef, (harnesses) =>
          harnesses.map((harness) => ({
            ...harness,
            version,
          })),
        );
      },
      refreshWorkspaceSnapshot: () => Ref.get(harnessesRef),
      rescanWorkspace: () => Effect.void,
      preloadAdapter: () => Effect.void,
      runtimeModeLimits: () => Effect.succeed([]),
      invalidateModelCaches: () => Effect.void,
      refreshModelCatalog: Effect.void,
      refreshUsageLimits: () => Effect.void,
      getHarnessMaintenanceCapabilitiesForInstance: (_instanceId, harness) =>
        Effect.succeed(lifecycleFor(harness)),
      setHarnessMaintenanceActionState,
      streamChanges: Stream.empty,
    };

    return {
      registry,
      harnessesRef,
      updateStatesRef,
    };
  });
}

const makeTestRunner = (
  registry: HarnessRegistry.HarnessRegistry["Service"],
  manifest: ModelManifest.ModelManifestData | (() => ModelManifest.ModelManifestData) = {
    version: 1,
    currentModels: {},
    compatibility: [CODEX_DRIVER, OPENCODE_DRIVER].map((driver) => ({
      driver,
      xcodeCodeRange: ">=0.0.42",
      ranges: [],
    })),
  },
  latestVersions: Layer.Layer<HarnessLatestVersions.HarnessLatestVersions> = HarnessLatestVersions.layer,
) => {
  const readManifest = Effect.sync(() => (typeof manifest === "function" ? manifest() : manifest));
  return Layer.build(
    HarnessMaintenanceRunner.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HarnessRegistry.HarnessRegistry, registry),
          Layer.succeed(ModelManifest.ModelManifest, {
            current: readManifest,
            refresh: readManifest,
            forceRefresh: readManifest,
            refreshOnDemand: readManifest,
            refreshInBackground: Effect.void,
          }),
          latestVersions,
          NodeFileSystem.layer,
          // Layers memoize by reference, so a test that provides the gate shares it.
          HarnessInstallationGate.layer,
        ),
      ),
    ),
  ).pipe(Effect.map(Context.get(HarnessMaintenanceRunner.HarnessMaintenanceRunner)));
};

// Effect's spawner extends the real process.env, so a case sets it and returns what was there.
function replaceServerEnv(values: Record<string, string | undefined>) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return previous;
}

describe("harnessMaintenanceRunner", () => {
  it.effect("runs the allowlisted provider update command and records success", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(baseNativeCliHarness);
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateHarness(NATIVE_CLI_DRIVER);
      assert.deepStrictEqual(calls, [
        {
          command: "native-agent",
          args: ["update"],
        },
      ]);
      assert.strictEqual(result.harnesses[0]?.updateState?.status, "succeeded");
      assert.deepStrictEqual(
        (yield* Ref.get(updateStatesRef)).map((state) => [state.status, state.message]),
        [
          ["queued", "Waiting for another harness update to finish."],
          ["running", "Checking for the latest version"],
          ["running", "Waiting for running harness work to finish."],
          ["running", "Running native-agent update"],
          ["running", "Verifying the installed version"],
          ["succeeded", "Harness updated."],
        ],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("auto-updates a day-old release when idle and retries a failure once", () => {
    const installed: string[] = [];
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const settings = yield* Settings.ServerSettingsService;
      const versionAdvisory = createHarnessVersionAdvisory({
        driver: NATIVE_CLI_DRIVER,
        currentVersion: baseNativeCliHarness.version,
        latestVersion: "1.0.0",
        maintenanceCapabilities: lifecycleFor(NATIVE_CLI_DRIVER),
      });
      const candidate = { ...baseNativeCliHarness, versionAdvisory };
      const { registry, harnessesRef } = yield* makeRegistry([
        candidate,
        { ...candidate, instanceId: HarnessInstanceId.make("native_work") },
        { ...baseHarness, versionAdvisory: { ...versionAdvisory, canUpdate: false } },
        { ...baseOpenCodeHarness, enabled: false, versionAdvisory },
        {
          ...baseHarness,
          instanceId: HarnessInstanceId.make("broken"),
          versionAdvisory,
          compatibilityAdvisory: {
            status: "supported",
            latestVersionStatus: "broken",
            message: null,
            recommendedVersion: "1.0.0",
            recommendedRange: null,
          },
        },
      ]);
      const runner = yield* makeTestRunner(registry);
      const otherServerBusy = yield* Ref.make(false);
      // Counts eligibility reads, so work can start at an exact point inside a sweep.
      const eligibilityReads = yield* Ref.make(0);
      const busyFromRead = yield* Ref.make(Number.POSITIVE_INFINITY);
      const machineBusy = Effect.all([
        Ref.get(otherServerBusy),
        Ref.getAndUpdate(eligibilityReads, (reads) => reads + 1),
        Ref.get(busyFromRead),
      ]).pipe(Effect.map(([busy, read, busyFrom]) => busy || read >= busyFrom));
      const sweep = HarnessAutoUpdate.sweep(machineBusy).pipe(
        Effect.provideService(HarnessRegistry.HarnessRegistry, registry),
        Effect.provideService(HarnessMaintenanceRunner.HarnessMaintenanceRunner, runner),
      );
      yield* sweep;
      yield* settings.updateSettings({ autoUpdateHarnesses: true });
      // Seeing the release starts its one-day wait.
      yield* sweep;
      yield* TestClock.adjust("1 day");
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, harness, status, requested_at, payload_json)
        VALUES ('run-1', 'thread-1', 1, 'codex', 'waiting', '2026-12-01', '{}')`;
      yield* sweep;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
      yield* settings.updateSettings({ enableHarnessUpdateChecks: false });
      yield* sweep;
      yield* settings.updateSettings({ enableHarnessUpdateChecks: true });
      yield* Ref.set(otherServerBusy, true);
      yield* sweep;
      assert.deepStrictEqual(installed, []);

      yield* Ref.set(otherServerBusy, false);
      yield* sweep;
      yield* sweep;
      assert.deepStrictEqual(installed, ["native-agent"]);
      assert.strictEqual((yield* registry.getHarnesses)[1]?.updateState?.status, "failed");

      yield* TestClock.adjust("1 day");
      // Work starts elsewhere once the retry has taken its lock, after this server's work drains
      // (the fourth read): the retry is not spent.
      yield* Ref.set(eligibilityReads, 0);
      yield* Ref.set(busyFromRead, 3);
      yield* sweep;
      assert.deepStrictEqual(installed, ["native-agent"]);
      assert.strictEqual((yield* registry.getHarnesses)[0]?.updateState?.status, "failed");
      yield* Ref.set(busyFromRead, Number.POSITIVE_INFINITY);
      yield* sweep;
      assert.deepStrictEqual(installed, ["native-agent", "native-agent"]);
      yield* TestClock.adjust("1 day");
      yield* sweep;
      assert.deepStrictEqual(installed, ["native-agent", "native-agent"]);

      // A newer release waits its own day, and the older release's failure is not its retry.
      const advise = (latestVersion: string) =>
        Ref.update(harnessesRef, (harnesses) =>
          harnesses.map((harness) =>
            harness.driver === NATIVE_CLI_DRIVER
              ? {
                  ...harness,
                  versionAdvisory: createHarnessVersionAdvisory({
                    driver: NATIVE_CLI_DRIVER,
                    currentVersion: harness.version,
                    latestVersion,
                    maintenanceCapabilities: lifecycleFor(NATIVE_CLI_DRIVER),
                  }),
                }
              : harness,
          ),
        );
      yield* advise("1.1.0");
      yield* sweep;
      yield* TestClock.adjust("1 day");
      yield* sweep;
      assert.strictEqual(installed.length, 3);
      yield* TestClock.adjust("1 day");
      yield* sweep;
      assert.strictEqual(installed.length, 4);
      // The older release coming back as the latest starts its day again.
      yield* advise("1.0.0");
      yield* TestClock.adjust("1 day");
      yield* sweep;
      assert.strictEqual(installed.length, 4);

      const target = { harness: NATIVE_CLI_DRIVER, instanceId: candidate.instanceId };
      // The installer's version reaches `canStart`, which can refuse a newer release.
      const offered: Array<string | null> = [];
      yield* runner.updateHarness({
        harness: baseHarness.driver,
        instanceId: baseHarness.instanceId,
        canStart: (version) => Effect.sync(() => offered.push(version)).pipe(Effect.as(false)),
      });
      assert.deepStrictEqual(offered, ["1.0.0"]);
      // Eligibility lost while this server's work drains still drops the install.
      const answers = [true, false];
      yield* runner.updateHarness({
        harness: baseHarness.driver,
        instanceId: baseHarness.instanceId,
        canStart: () => Effect.sync(() => answers.shift() ?? false),
      });
      assert.deepStrictEqual(answers, []);
      yield* runner.updateHarness({ ...target, canStart: () => Effect.succeed(false) });
      assert.strictEqual(installed.length, 4);
      assert.strictEqual((yield* registry.getHarnesses)[0]?.updateState?.status, "failed");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Settings.ServerSettingsService.layerTest(),
          HarnessInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner((command) => {
            installed.push(command);
            return { exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)) };
          }),
        ),
      ),
    );
  });

  it.effect("a release's one-day wait survives a server restart", () => {
    const installed: string[] = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry({
        ...baseNativeCliHarness,
        versionAdvisory: createHarnessVersionAdvisory({
          driver: NATIVE_CLI_DRIVER,
          currentVersion: baseNativeCliHarness.version,
          latestVersion: "1.0.0",
          maintenanceCapabilities: lifecycleFor(NATIVE_CLI_DRIVER),
        }),
      });
      const runner = yield* makeTestRunner(registry);
      // A sweep keeps nothing in memory, so each one stands for a newly started server's first.
      const firstSweepAfterStart = HarnessAutoUpdate.sweep(Effect.succeed(false)).pipe(
        Effect.provideService(HarnessRegistry.HarnessRegistry, registry),
        Effect.provideService(HarnessMaintenanceRunner.HarnessMaintenanceRunner, runner),
      );
      yield* firstSweepAfterStart;
      assert.deepStrictEqual(installed, []);
      yield* TestClock.adjust("1 day");
      yield* firstSweepAfterStart;
      assert.deepStrictEqual(installed, ["native-agent"]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Settings.ServerSettingsService.layerTest({ autoUpdateHarnesses: true }),
          HarnessInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner((command) => {
            installed.push(command);
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("a work lease shows as machine work until it is released", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xcode-work-lease-" });
      assert.isFalse(yield* machineHasWork(directory));
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* workLease(directory);
          assert.isTrue(yield* machineHasWork(directory));
        }),
      );
      assert.isFalse(yield* machineHasWork(directory));
      assert.isFalse(yield* machineHasWork(`${directory}/missing`));
      yield* fileSystem.writeFileString(`${directory}/file`, "");
      assert.isTrue(yield* machineHasWork(`${directory}/file`));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("runs the update command without the server's AppImage runtime", () =>
    Effect.gen(function* () {
      const appDir = "/tmp/.mount_X-CodXXXX";
      const runtime = {
        APPIMAGE: "/home/ada/X-Code.AppImage",
        APPDIR: appDir,
        ARGV0: "/home/ada/X-Code.AppImage",
        OWD: "/home/ada",
        LD_LIBRARY_PATH: `${appDir}/usr/lib`,
      };
      const keys = Object.keys(runtime);
      yield* Effect.acquireRelease(
        Effect.sync(() => replaceServerEnv(runtime)),
        (previous) => Effect.sync(() => replaceServerEnv(previous)),
      );
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const seenPath = path.join(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "xcode-update-env-" }),
        "seen",
      );
      const nodeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // The real spawner builds the child's environment; only the executable is swapped for one that reports it.
      const reportingSpawner = ChildProcessSpawner.make((command) =>
        nodeSpawner.spawn(
          ChildProcess.make(
            process.execPath,
            [
              "-e",
              `require("node:fs").appendFileSync(process.argv[1], JSON.stringify(${JSON.stringify(keys)}.filter((key) => key in process.env)) + "\\n")`,
              seenPath,
            ],
            command._tag === "StandardCommand" ? command.options : {},
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseNativeCliHarness);
        const updater = yield* makeTestRunner(registry);
        yield* updater.updateHarness(NATIVE_CLI_DRIVER);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("1.0.0"),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, reportingSpawner),
          ),
        ),
      );

      const seen = (yield* fileSystem.readFileString(seenPath)).trim().split("\n");
      assert.deepStrictEqual(seen, ["[]"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("allows Homebrew to fail a stalled download and retries after releasing its lock", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { registry } = yield* makeRegistry(baseHarness);
      const maintenance = makeHarnessMaintenanceCapabilities({
        harness: CODEX_DRIVER,
        packageName: null,
        updateExecutable: "brew",
        updateArgs: ["upgrade", "--cask", "codex"],
        updateLockKey: "homebrew",
      });
      let curlConfigPath: string | undefined;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          assert(command._tag === "StandardCommand");
          const configPath = command.options.env?.HOMEBREW_CURLRC;
          assert(typeof configPath === "string");
          curlConfigPath = configPath;
          const config = yield* fileSystem.readFileString(curlConfigPath).pipe(Effect.orDie);
          assert.include(config, "speed-limit = 1");
          assert.include(config, "speed-time = 120");
          return mockHandle({ code: 1, stderr: "curl: (28) Operation too slow" });
        }),
      );
      const updater = yield* makeTestRunner({
        ...registry,
        getHarnessMaintenanceCapabilitiesForInstance: () => Effect.succeed(maintenance),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      for (let attempt = 0; attempt < 2; attempt++) {
        const result = yield* updater.updateHarness(CODEX_DRIVER);
        assert.equal(result.harnesses[0]?.updateState?.status, "failed");
        assert.include(result.harnesses[0]?.updateState?.output ?? "", "Operation too slow");
        assert(curlConfigPath);
        assert.isFalse(yield* fileSystem.exists(curlConfigPath));
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeFileSystem.layer,
          layerLatestVersionHttpClient("1.0.0"),
          Layer.succeed(HostProcess.Environment, {}),
          layerNonWindowsPlatform,
        ),
      ),
    ),
  );

  it.effect.each([
    { name: "succeeds", failure: undefined, status: "succeeded", message: "Harness updated." },
    { name: "fails", failure: "Download failed.", status: "failed", message: "Download failed." },
  ] as const)("runs a managed runtime update without a command: $name", (testCase) => {
    const spawned: Array<string> = [];
    let managedRuns = 0;
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(
        { ...baseHarness, version: "1.0.0" },
        { installedVersionAfterUpdate: "1.1.0" },
      );
      const updater = yield* makeTestRunner({
        ...registry,
        getHarnessMaintenanceCapabilitiesForInstance: (_instanceId, harness) =>
          Effect.succeed({
            ...makeManualOnlyHarnessMaintenanceCapabilities({ harness, packageName: null }),
            latestVersion: "1.1.0",
            managedUpdate: {
              lockKey: "codex-managed",
              run: (onProgress) =>
                onProgress("Downloading the runtime.").pipe(
                  Effect.andThen(() => {
                    managedRuns += 1;
                    return testCase.failure === undefined
                      ? Effect.void
                      : Effect.fail(new ManagedInstallError({ detail: testCase.failure }));
                  }),
                ),
            },
          }),
      });
      // Open sessions keep the runtime they started on, so a managed update must not wait for them.
      const gate = yield* HarnessInstallationGate.HarnessInstallationGate;
      yield* gate.execute(CODEX_INSTANCE_ID, Effect.never).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const result = yield* updater.updateHarness(CODEX_DRIVER);
      assert.strictEqual(managedRuns, 1);
      assert.deepStrictEqual(spawned, []);
      assert.strictEqual(result.harnesses[0]?.updateState?.status, testCase.status);
      assert.strictEqual(result.harnesses[0]?.updateState?.message, testCase.message);
      assert.include(
        (yield* Ref.get(updateStatesRef)).map((state) => state.message),
        "Downloading the runtime.",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          HarnessInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("9.9.9"),
          layerMockSpawner((command) => {
            spawned.push(command);
            return {};
          }),
        ),
      ),
    );
  });

  it.effect.each([
    { name: "current", probe: {}, skip: true },
    { name: "failed", probe: { status: "error" }, skip: false },
    { name: "behind", probe: { version: "2.1.309" }, skip: false },
  ] as const)("only skips a successful fresh current probe: $name", ({ probe, skip }) => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    const refreshedInstanceIds: Array<HarnessInstanceId> = [];
    return Effect.gen(function* () {
      const { registry, updateStatesRef, harnessesRef } = yield* makeRegistry({
        ...baseHarness,
        version: "2.1.309",
        versionAdvisory: {
          status: "behind_latest",
          currentVersion: "2.1.309",
          latestVersion: "2.1.310",
          updateCommand: "claude update",
          canUpdate: true,
          checkedAt: "2026-04-10T00:00:00.000Z",
          message: "Update available.",
        },
      });
      const updater = yield* makeTestRunner({
        ...registry,
        refreshInstance: (instanceId) => {
          refreshedInstanceIds.push(instanceId);
          return Ref.updateAndGet(harnessesRef, (harnesses) =>
            harnesses.map((harness) =>
              harness.instanceId === instanceId
                ? {
                    ...harness,
                    version: "2.1.310",
                    ...probe,
                    checkedAt: "2026-04-10T00:00:01.000Z",
                  }
                : harness,
            ),
          );
        },
        getHarnessMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed(
            makeHarnessMaintenanceCapabilities({
              harness: CODEX_DRIVER,
              packageName: "@anthropic-ai/claude-code",
              updateExecutable: "claude",
              updateArgs: ["update"],
              updateLockKey: "claudeAgent-native",
            }),
          ),
      });

      const result = yield* updater.updateHarness(CODEX_DRIVER);
      assert.deepStrictEqual(refreshedInstanceIds, [CODEX_INSTANCE_ID]);
      assert.deepStrictEqual(calls, skip ? [] : [{ command: "claude", args: ["update"] }]);
      if (!skip) return;
      assert.strictEqual(result.harnesses[0]?.updateState?.status, "succeeded");
      assert.strictEqual(result.harnesses[0]?.updateState?.message, "Already up to date.");
      assert.deepStrictEqual(
        (yield* Ref.get(updateStatesRef)).map((state) => [state.status, state.message]),
        [
          ["queued", "Waiting for another harness update to finish."],
          ["running", "Checking for the latest version"],
          ["succeeded", "Already up to date."],
        ],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("2.1.310"),
          layerMockSpawner((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect.each([
    {
      name: "last error line",
      stdout: "checking install\n",
      stderr: "Error: Could not detect the Codex installation method.\n\n",
      code: 1,
      message:
        "Update command exited with code 1: Error: Could not detect the Codex installation method.",
      output: "checking install",
    },
    {
      name: "npm system error over its trailing hints",
      stdout: "",
      stderr: [
        "npm error code EACCES",
        "npm error Error: EACCES: permission denied, rename '/usr/lib/node_modules/@openai/codex'",
        "npm error If you believe this might be a permissions issue, please double-check the permissions.",
        "npm error A complete log of this run can be found in: /tmp/npm-debug-0.log",
      ].join("\n"),
      code: 243,
      message:
        "Update command exited with code 243: npm error Error: EACCES: permission denied, rename '/usr/lib/node_modules/@openai/codex'",
      output: "npm error code EACCES",
    },
    {
      name: "npm network error over its proxy hint",
      stdout: "",
      stderr: [
        "npm error code ECONNREFUSED",
        "npm error syscall connect",
        "npm error errno ECONNREFUSED",
        "npm error FetchError: request to http://127.0.0.1:9/@openai%2fcodex failed, reason: connect ECONNREFUSED 127.0.0.1:9",
        "npm error     at ClientRequest.<anonymous> (/usr/lib/node_modules/npm/node_modules/minipass-fetch/lib/index.js:130:14)",
        "npm error",
        "npm error If you are behind a proxy, please make sure that the 'proxy' config is set properly.  See: 'npm help config'",
        "npm error A complete log of this run can be found in: /tmp/npm-debug-0.log",
      ].join("\n"),
      code: 1,
      message:
        "Update command exited with code 1: npm error FetchError: request to http://127.0.0.1:9/@openai%2fcodex failed, reason: connect ECONNREFUSED 127.0.0.1:9",
      output: "npm error code ECONNREFUSED",
    },
    {
      name: "npm registry error over its trailing hints",
      stdout: "",
      stderr: [
        "npm error code E404",
        "npm error 404 Not Found - GET https://npm.jsr.io/@openai%2fcodex",
        "npm error 404",
        "npm error 404  The requested resource '@openai/codex@latest' could not be found or you do not have permission to access it.",
        "npm error 404",
        "npm error 404 Note that you can also install from a",
        "npm error 404 tarball, folder, http url, or git url.",
        "npm error A complete log of this run can be found in: /tmp/npm-debug-0.log",
      ].join("\n"),
      code: 1,
      message:
        "Update command exited with code 1: npm error 404 Not Found - GET https://npm.jsr.io/@openai%2fcodex",
      output: "npm error code E404",
    },
    {
      name: "Homebrew error with the command that fixes it on the next line",
      stdout: "",
      stderr: [
        "Error: You have not agreed to the Xcode license. Please resolve this by running:",
        "  sudo xcodebuild -license accept",
        "",
      ].join("\n"),
      code: 1,
      message: /Xcode license\. Please resolve this by running:\s+sudo xcodebuild -license accept$/,
      output: "sudo xcodebuild -license accept",
    },
    {
      name: "Homebrew error on stderr with its details on stdout",
      stdout: "==> 1 Pinned formula\nopencode 2.0.25 -> 2.0.29\n",
      stderr: [
        "Error: Not upgrading 1 pinned package:",
        "",
        "This is a Tier 3 configuration:",
        "  https://docs.brew.sh/Support-Tiers#tier-3",
        "",
      ].join("\n"),
      code: 1,
      message:
        "Update command exited with code 1: Error: Not upgrading 1 pinned package: opencode 2.0.25 -> 2.0.29",
      output: "==> 1 Pinned formula",
    },
  ] as const)(
    "records command failure output in harness update state: $name",
    ({ stdout, stderr, code, message, output }) =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry();
        const updater = yield* makeTestRunner(registry);

        const result = yield* updater.updateHarness(CODEX_DRIVER);
        const updateState = result.harnesses[0]?.updateState;

        assert.strictEqual(updateState?.status, "failed");
        if (typeof message === "string") {
          assert.strictEqual(updateState?.message, message);
        } else {
          assert.match(updateState?.message ?? "", message);
        }
        assert.include(updateState?.output ?? "", output);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("1.0.0"),
            layerMockSpawner(() => ({ stdout, stderr, code })),
          ),
        ),
      ),
  );

  it.effect(
    "marks successful commands as unchanged when the refreshed provider is still outdated",
    () =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry({
          ...baseHarness,
          installed: true,
          version: "0.1.0",
        });
        const updater = yield* makeTestRunner(registry);

        const result = yield* updater.updateHarness(CODEX_DRIVER);

        assert.strictEqual(result.harnesses[0]?.updateState?.status, "unchanged");
        assert.include(result.harnesses[0]?.updateState?.message ?? "", "still detects");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("9.9.9"),
            layerMockSpawner(() => ({ stdout: "updated" })),
          ),
        ),
      ),
  );

  // A native updater such as `claude update` downloads a ~300 MB binary and
  // prints nothing while it does. Killed mid-download, it leaves a truncated
  // binary behind that later updates mistake for an install.
  it.effect.each([
    { runFor: "2 hours", status: "succeeded", message: "Harness updated." },
  ] as const)("lets a slow installer run for $runFor", ({ runFor, status, message }) => {
    const started = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseNativeCliHarness);
      const updater = yield* makeTestRunner(registry);

      const update = yield* updater.updateHarness(NATIVE_CLI_DRIVER).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* TestClock.adjust(runFor);
      const result = yield* Fiber.join(update);

      assert.strictEqual(result.harnesses[0]?.updateState?.status, status);
      assert.strictEqual(result.harnesses[0]?.updateState?.message, message);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner(() => ({
            exitCode: Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.sleep(runFor)),
              Effect.as(ChildProcessSpawner.ExitCode(0)),
            ),
          })),
        ),
      ),
    );
  });

  it.effect("prevents concurrent updates for the same provider", () => {
    const startedLatch: { resolve: () => void } = { resolve: () => {} };
    const releaseLatch: { resolve: () => void } = { resolve: () => {} };
    const started = new Promise<void>((resolve) => {
      startedLatch.resolve = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLatch.resolve = resolve;
    });
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);

      const first = yield* updater.updateHarness(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => started);

      const second = yield* updater.updateHarness(CODEX_DRIVER).pipe(Effect.exit);
      assert.strictEqual(Exit.isFailure(second), true);
      if (Exit.isFailure(second)) {
        const error = Cause.squash(second.cause);
        assert.strictEqual(isServerHarnessUpdateError(error), true);
        if (isServerHarnessUpdateError(error)) {
          assert.include(error.reason, "already running");
        }
      }

      releaseLatch.resolve();
      yield* Fiber.join(first);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner(() => {
            startedLatch.resolve();
            return {
              stdout: "updated",
              exitCode: Effect.promise(() => release).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(0)),
              ),
            };
          }),
        ),
      ),
    );
  });

  it.effect("holds every instance that shares the updated installation", () => {
    const CODEX_WORK_INSTANCE_ID = HarnessInstanceId.make("codex_work");
    const localAccount = HarnessInstanceId.make("codex_local_account");
    const updateStarted = Deferred.makeUnsafe<void>();
    const log: Array<string> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(
        [
          baseHarness,
          { ...baseHarness, instanceId: CODEX_WORK_INSTANCE_ID },
          { ...baseHarness, instanceId: localAccount },
          baseOpenCodeHarness,
        ],
        { installedVersionAfterUpdate: "1.0.0" },
      );
      // OpenCode installs into the same npm prefix, so it shares the lock key but not the package.
      const updater = yield* makeTestRunner({
        ...registry,
        getHarnessMaintenanceCapabilitiesForInstance: (instanceId, harness) =>
          Effect.succeed({
            ...lifecycleFor(harness),
            ...(instanceId === localAccount ? { update: null } : {}),
            ...(instanceId === CODEX_WORK_INSTANCE_ID ? {} : { installPath: "/bin/codex" }),
          }),
        prepareUpdate: (instanceIds) =>
          Effect.sync(() => log.push(`prepared ${instanceIds.join(",")}`)),
      });
      const gate = yield* HarnessInstallationGate.HarnessInstallationGate;

      const update = yield* updater.updateHarness(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Deferred.await(updateStarted);
      const shared = yield* gate
        .execute(
          CODEX_WORK_INSTANCE_ID,
          Effect.sync(() => log.push("shared installation ran")),
        )
        .pipe(Effect.forkScoped);
      const other = yield* gate
        .execute(
          OPENCODE_INSTANCE_ID,
          Effect.sync(() => log.push("other driver ran")),
        )
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(update);
      yield* Fiber.join(shared);
      yield* Fiber.join(other);

      assert.deepStrictEqual(log, [
        `prepared ${CODEX_INSTANCE_ID},${CODEX_WORK_INSTANCE_ID},${localAccount}`,
        "other driver ran",
        "update command exited",
        "shared installation ran",
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          HarnessInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner(() => ({
            exitCode: Deferred.succeed(updateStarted, undefined).pipe(
              Effect.andThen(Effect.sleep("1 minute")),
              Effect.andThen(Effect.sync(() => log.push("update command exited"))),
              Effect.as(ChildProcessSpawner.ExitCode(0)),
            ),
          })),
        ),
      ),
    );
  });

  it.effect(
    "keeps the update command running and records its result when the caller is interrupted",
    () =>
      Effect.gen(function* () {
        const kills: Array<string> = [];
        const spawned = yield* Deferred.make<void>();
        const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const finished = yield* Deferred.make<ServerHarnessUpdateState>();
        const spawner = ChildProcessSpawner.make(() =>
          Deferred.succeed(spawned, undefined).pipe(
            Effect.as(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Deferred.await(exit),
                exitStatus: Effect.map(Deferred.await(exit), (code) => ({
                  _tag: "Exited",
                  code,
                })),
                isRunning: Effect.succeed(true),
                kill: () => Effect.sync(() => kills.push("kill")),
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.make(encoder.encode("added 1 package")),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const { registry } = yield* makeRegistry(baseOpenCodeHarness);
          const updater = yield* makeTestRunner({
            ...registry,
            setHarnessMaintenanceActionState: Effect.fn(
              "harnessMaintenanceRunner.test.recordFinishedState",
            )(function* (input) {
              const harnesses = yield* registry.setHarnessMaintenanceActionState(input);
              const status = input.state?.status;
              if (input.state && status !== "queued" && status !== "running") {
                yield* Deferred.succeed(finished, input.state);
              }
              return harnesses;
            }),
          });

          const caller = yield* updater.updateHarness(OPENCODE_DRIVER).pipe(Effect.forkChild);
          yield* Deferred.await(spawned);
          yield* Fiber.interrupt(caller);

          assert.deepStrictEqual(
            kills,
            [],
            "interrupting the updateHarness caller killed the running npm install",
          );

          yield* Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0));
          const finalState = yield* Deferred.await(finished);
          assert.strictEqual(finalState.status, "succeeded");
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              layerNonWindowsPlatform,
              layerLatestVersionHttpClient("0.0.0"),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
          ),
        );
      }),
  );

  it.effect("resolves npm to a .cmd shim from the provider's PATH on win32", () => {
    const captured: Array<{
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly shell: boolean | string | undefined;
      readonly env: NodeJS.ProcessEnv | undefined;
    }> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseHarness, {
        installedVersionAfterUpdate: "1.0.0",
      });
      const runner = yield* makeTestRunner({
        ...registry,
        getHarnessMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed(
            makeHarnessMaintenanceCapabilities({
              harness: CODEX_DRIVER,
              packageName: "@openai/codex",
              updateExecutable: "npm",
              updateArgs: ["install", "-g", "@openai/codex@latest"],
              updateLockKey: "npm-global",
              env: { PATH: "C:\\fake\\npm" },
            }),
          ),
      });

      const result = yield* runner.updateHarness(CODEX_DRIVER);

      assert.strictEqual(captured.length, 1);
      const call = captured[0];
      assert.ok(call, "expected the spawner to be invoked once");
      assert.strictEqual(
        call.command,
        '^"C:\\fake\\npm\\npm.cmd^" ^"install^" ^"-g^" ^"@openai/codex@latest^"',
      );
      assert.deepEqual(call.args, []);
      assert.strictEqual(call.shell, true);
      assert.strictEqual(call.env?.PATH, "C:\\fake\\npm");
      assert.strictEqual(result.harnesses[0]?.updateState?.status, "succeeded");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "win32"),
          // Only the provider's PATH has npm.
          Layer.succeed(HostProcess.Environment, {
            PATH: "C:\\Windows\\System32",
            PATHEXT: ".COM;.EXE;.BAT;.CMD",
          }),
          Layer.succeed(SpawnExecutableResolution, (command, _platform, env) =>
            command === "npm" && env.PATH === "C:\\fake\\npm"
              ? "C:\\fake\\npm\\npm.cmd"
              : undefined,
          ),
          layerLatestVersionHttpClient("1.0.0"),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              const childProcess = command as unknown as {
                readonly command: string;
                readonly args: ReadonlyArray<string>;
                readonly options: {
                  readonly shell?: boolean | string | undefined;
                  readonly env?: NodeJS.ProcessEnv | undefined;
                };
              };
              captured.push({
                command: childProcess.command,
                args: childProcess.args,
                shell: childProcess.options.shell,
                env: childProcess.options.env,
              });
              return Effect.succeed(mockHandle({ stdout: "updated" }));
            }),
          ),
        ),
      ),
    );
  });
});

it.effect.each([
  {
    mode: "default-precurrent",
    version: "1.14.19",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "default",
    version: "1.14.19",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "targeted",
    version: "1.14.19",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "targeted-current",
    version: "1.14.20",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "unknown",
    version: "1.14.19",
    installation: { installedVersion: null },
    status: "unchanged",
  },
  { mode: "legacy", version: "1.14.20", installation: {}, status: "succeeded" },
] as const)(
  "verifies the $mode OpenCode update using the refreshed installation",
  ({ mode, version, installation, status }) => {
    const calls: string[] = [];
    const capabilities = lifecycleFor(OPENCODE_DRIVER);
    const pinnedCapabilities = {
      ...capabilities,
      update: { ...capabilities.update!, lockKey: "npm-global:/fixture" },
    };
    const manifest: ModelManifest.ModelManifestData = {
      version: 1,
      currentModels: {},
      compatibility: [
        {
          driver: OPENCODE_DRIVER,
          xcodeCodeRange: ">=0.0.42",
          recommendedVersion: "1.14.20",
          ranges: [{ range: "=1.14.20", status: "supported" }],
        },
      ],
    };
    return Effect.gen(function* () {
      const { registry, harnessesRef } = yield* makeRegistry({ ...baseOpenCodeHarness, version });
      const httpClient = yield* HttpClient.HttpClient;
      const latestVersions = yield* HarnessLatestVersions.HarnessLatestVersions;
      const updater = yield* makeTestRunner(
        {
          ...registry,
          refreshInstance: () =>
            Ref.updateAndGet(harnessesRef, (harnesses) =>
              harnesses.map((harness) => ({
                ...harness,
                ...(mode === "default-precurrent" ? installation : {}),
                checkedAt: "2026-04-10T00:00:01.000Z",
              })),
            ),
          getHarnessMaintenanceCapabilitiesForInstance: () => Effect.succeed(pinnedCapabilities),
          refreshAfterUpdate: () =>
            Effect.gen(function* () {
              assert.strictEqual(calls.length, 1);
              const refreshed = yield* enrichHarnessSnapshotWithVersionAdvisory(
                { ...baseOpenCodeHarness, version, ...installation },
                pinnedCapabilities,
              ).pipe(
                Effect.provideService(HttpClient.HttpClient, httpClient),
                Effect.provideService(HarnessLatestVersions.HarnessLatestVersions, latestVersions),
              );
              return yield* Ref.updateAndGet(harnessesRef, (harnesses) =>
                harnesses.map((harness) => ({ ...harness, ...refreshed })),
              );
            }),
        },
        manifest,
      );

      const result = yield* updater.updateHarness({
        harness: OPENCODE_DRIVER,
        ...(mode.startsWith("default") ? {} : { targetVersion: "1.14.20" }),
      });

      assert.deepStrictEqual(
        calls,
        mode === "default-precurrent"
          ? []
          : [`npm install -g opencode-ai@${mode.startsWith("default") ? "latest" : "1.14.20"}`],
      );
      const harness = result.harnesses[0];
      assert.ok(harness);
      assert.strictEqual(harness.updateState?.status, status);
      if (mode === "default" || mode === "default-precurrent" || mode === "targeted") {
        assert.strictEqual(
          harness.updateState?.message,
          "OpenCode CLI updated. Restart the configured local OpenCode server to use the new version.",
        );
      }
      assert.strictEqual(harness.version, version);
      assert.strictEqual("installedVersion" in harness, mode !== "legacy");
      if (mode === "default-precurrent") return;
      assert.strictEqual(
        harness.versionAdvisory?.status,
        mode === "unknown" ? "unknown" : "current",
      );
      assert.strictEqual(
        harness.versionAdvisory?.currentVersion,
        mode === "unknown" ? null : "1.14.20",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          HarnessLatestVersions.layer,
          layerLatestVersionHttpClient("1.14.20"),
          layerMockSpawner((command, args) => {
            calls.push([command, ...args].join(" "));
            return { stdout: "installed" };
          }),
        ),
      ),
    );
  },
);

it.effect("refuses incompatible latest versions and unapproved or unpinnable targets", () => {
  const calls: string[] = [];
  const manifest: ModelManifest.ModelManifestData = {
    version: 1,
    currentModels: {},
    compatibility: [
      {
        driver: "codex",
        xcodeCodeRange: ">=0.0.42",
        recommendedVersion: "2.0.0",
        ranges: [
          { range: "=2.0.0", status: "supported" },
          { range: ">2.0.0", status: "broken" },
        ],
      },
    ],
  };
  return Effect.gen(function* () {
    const { registry, harnessesRef } = yield* makeRegistry();
    const pinnedCapabilities = makeHarnessMaintenanceCapabilities({
      harness: CODEX_DRIVER,
      packageName: "@openai/codex",
      updateExecutable: "npm",
      updateArgs: ["install", "-g", "@openai/codex@latest"],
      updateLockKey: "npm-global:/fixture",
    });
    const updater = yield* makeTestRunner(
      {
        ...registry,
        getHarnessMaintenanceCapabilitiesForInstance: () => Effect.succeed(pinnedCapabilities),
      },
      manifest,
    );
    for (const targetVersion of [undefined, "", "1.0.0", "2.0.0; echo unsafe"]) {
      const result = yield* updater.updateHarness({
        harness: CODEX_DRIVER,
        ...(targetVersion !== undefined ? { targetVersion } : {}),
      });
      assert.strictEqual(result.harnesses[0]?.updateState?.status, "failed");
    }
    assert.deepStrictEqual(calls, []);
    yield* Ref.update(harnessesRef, (harnesses) =>
      harnesses.map((entry) => ({ ...entry, version: "2.0.0" })),
    );
    const installed = yield* updater.updateHarness({
      harness: CODEX_DRIVER,
      targetVersion: "2.0.0",
    });
    assert.deepStrictEqual(calls, ["install -g @openai/codex@2.0.0"]);
    assert.strictEqual(installed.harnesses[0]?.updateState?.status, "succeeded");
    yield* Ref.update(harnessesRef, (harnesses) =>
      harnesses.map((entry) => ({ ...entry, version: "1.0.0" })),
    );
    const unchanged = yield* updater.updateHarness({
      harness: CODEX_DRIVER,
      targetVersion: "2.0.0",
    });
    assert.strictEqual(unchanged.harnesses[0]?.updateState?.status, "unchanged");
    const nativeUpdater = yield* makeTestRunner(
      {
        ...registry,
        getHarnessMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed({
            ...pinnedCapabilities,
            update: { ...pinnedCapabilities.update!, lockKey: "codex-native" },
          }),
      },
      manifest,
    );
    const refused = yield* nativeUpdater.updateHarness({
      harness: CODEX_DRIVER,
      targetVersion: "2.0.0",
    });
    assert.strictEqual(refused.harnesses[0]?.updateState?.status, "failed");
    assert.strictEqual(calls.length, 2);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerNonWindowsPlatform,
        layerLatestVersionHttpClient("3.0.0"),
        layerMockSpawner((_command, args) => {
          calls.push(args.join(" "));
          return { stdout: "installed" };
        }),
      ),
    ),
  );
});

it.effect(
  "refuses unpinned updates when requireVerifiedLatestVersion lookup fails or is broken",
  () => {
    const calls: string[] = [];
    let channelVersion: string | null = null;
    const manifest: ModelManifest.ModelManifestData = {
      version: 1,
      currentModels: {},
      compatibility: [
        {
          driver: CODEX_DRIVER,
          xcodeCodeRange: ">=0.0.42",
          recommendedVersion: "1.5.22",
          ranges: [{ range: "=1.5.25", status: "broken" }],
        },
      ],
    };
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const capabilities = {
        ...makeHarnessMaintenanceCapabilities({
          harness: CODEX_DRIVER,
          packageName: null,
          updateExecutable: "/home/dev/.local/bin/agy",
          updateArgs: ["update"],
          updateLockKey: "antigravity-path:/home/dev/.local/bin/agy",
          updateCommand: "agy update",
          latestVersion: null,
          lookupLatestVersion: Effect.sync(() => channelVersion),
        }),
        latestVersionCacheKey: "antigravity-cli-manifest",
        requireVerifiedLatestVersion: true,
      };
      const updater = yield* makeTestRunner(
        {
          ...registry,
          getHarnessMaintenanceCapabilitiesForInstance: () => Effect.succeed(capabilities),
        },
        manifest,
      );

      const unverified = yield* updater.updateHarness({ harness: CODEX_DRIVER });
      assert.strictEqual(unverified.harnesses[0]?.updateState?.status, "failed");
      assert.match(unverified.harnesses[0]?.updateState?.message ?? "", /Could not verify/);
      assert.deepStrictEqual(calls, []);

      channelVersion = "1.5.25";
      const withdrawn = yield* updater.updateHarness({ harness: CODEX_DRIVER });
      assert.strictEqual(withdrawn.harnesses[0]?.updateState?.status, "failed");
      assert.match(withdrawn.harnesses[0]?.updateState?.message ?? "", /incompatible/);
      assert.deepStrictEqual(calls, []);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.5.22"),
          layerMockSpawner((_command, args) => {
            calls.push(args.join(" "));
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  },
);

it.effect(
  "rechecks requireVerifiedLatestVersion after waiting for active provider work to finish",
  () => {
    const calls: string[] = [];
    let channelVersion: string | null = "1.5.22";
    let markLatestBrokenOnLookup = false;
    const baseManifest: ModelManifest.ModelManifestData = {
      version: 1,
      currentModels: {},
      compatibility: [
        {
          driver: CODEX_DRIVER,
          xcodeCodeRange: ">=0.0.42",
          recommendedVersion: "1.5.22",
          ranges: [{ range: "=1.5.25", status: "broken" }],
        },
      ],
    };
    let currentManifest = baseManifest;
    return Effect.gen(function* () {
      let waitingForDrain = Deferred.makeUnsafe<void>();
      const { registry } = yield* makeRegistry();
      const capabilities = {
        ...makeHarnessMaintenanceCapabilities({
          harness: CODEX_DRIVER,
          packageName: null,
          updateExecutable: "/home/dev/.local/bin/agy",
          updateArgs: ["update"],
          updateLockKey: "antigravity-path:/home/dev/.local/bin/agy",
          updateCommand: "agy update",
          latestVersion: null,
          lookupLatestVersion: Effect.sync(() => {
            if (markLatestBrokenOnLookup) {
              currentManifest = {
                ...baseManifest,
                compatibility: [
                  {
                    driver: CODEX_DRIVER,
                    xcodeCodeRange: ">=0.0.42",
                    recommendedVersion: "1.5.21",
                    ranges: [
                      { range: "=1.5.25", status: "broken" },
                      { range: "=1.5.22", status: "broken" },
                    ],
                  },
                ],
              };
            }
            return channelVersion;
          }),
        }),
        latestVersionCacheKey: "antigravity-cli-manifest",
        requireVerifiedLatestVersion: true,
      };
      const updater = yield* makeTestRunner(
        {
          ...registry,
          getHarnessMaintenanceCapabilitiesForInstance: () => Effect.succeed(capabilities),
          setHarnessMaintenanceActionState: (input) =>
            registry
              .setHarnessMaintenanceActionState(input)
              .pipe(
                Effect.tap(() =>
                  input.state?.message === "Waiting for running harness work to finish."
                    ? Deferred.succeed(waitingForDrain, undefined).pipe(Effect.asVoid)
                    : Effect.void,
                ),
              ),
        },
        () => currentManifest,
      );
      const gate = yield* HarnessInstallationGate.HarnessInstallationGate;

      const runWithPostDrainVersion = (
        nextVersion: string | null,
        options?: { readonly breakDuringRecheck?: boolean },
      ) =>
        Effect.gen(function* () {
          currentManifest = baseManifest;
          markLatestBrokenOnLookup = false;
          channelVersion = "1.5.22";
          waitingForDrain = Deferred.makeUnsafe<void>();
          const workStarted = Deferred.makeUnsafe<void>();
          const releaseWork = Deferred.makeUnsafe<void>();
          const activeWork = yield* gate
            .execute(
              CODEX_INSTANCE_ID,
              Deferred.succeed(workStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseWork)),
              ),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(workStarted);

          const updateFiber = yield* updater
            .updateHarness({ harness: CODEX_DRIVER })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(waitingForDrain);
          channelVersion = nextVersion;
          markLatestBrokenOnLookup = options?.breakDuringRecheck ?? false;
          yield* Deferred.succeed(releaseWork, undefined);
          yield* Fiber.join(activeWork);
          return yield* Fiber.join(updateFiber);
        });

      const unverified = yield* runWithPostDrainVersion(null);
      assert.strictEqual(unverified.harnesses[0]?.updateState?.status, "failed");
      assert.match(unverified.harnesses[0]?.updateState?.message ?? "", /Could not verify/);
      assert.deepStrictEqual(calls, []);

      const withdrawn = yield* runWithPostDrainVersion("1.5.25");
      assert.strictEqual(withdrawn.harnesses[0]?.updateState?.status, "failed");
      assert.match(withdrawn.harnesses[0]?.updateState?.message ?? "", /incompatible/);
      assert.deepStrictEqual(calls, []);

      const manifestUpdatedDuringLookup = yield* runWithPostDrainVersion("1.5.22", {
        breakDuringRecheck: true,
      });
      assert.strictEqual(manifestUpdatedDuringLookup.harnesses[0]?.updateState?.status, "failed");
      assert.match(
        manifestUpdatedDuringLookup.harnesses[0]?.updateState?.message ?? "",
        /incompatible/,
      );
      assert.deepStrictEqual(calls, []);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          HarnessInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.5.22"),
          layerMockSpawner((_command, args) => {
            calls.push(args.join(" "));
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  },
);

it.effect("fails a manual update and drops an auto-update when provider work stays busy", () => {
  const calls: string[] = [];
  return Effect.gen(function* () {
    const gate = yield* HarnessInstallationGate.HarnessInstallationGate;
    const { registry } = yield* makeRegistry();
    let waitingForDrain = Deferred.makeUnsafe<void>();
    const updater = yield* makeTestRunner({
      ...registry,
      setHarnessMaintenanceActionState: (input) =>
        registry
          .setHarnessMaintenanceActionState(input)
          .pipe(
            Effect.tap(() =>
              input.state?.message === "Waiting for running harness work to finish."
                ? Deferred.succeed(waitingForDrain, undefined)
                : Effect.void,
            ),
          ),
    });
    const workStarted = yield* Deferred.make<void>();
    const releaseWork = yield* Deferred.make<void>();
    const activeWork = yield* gate
      .execute(
        CODEX_INSTANCE_ID,
        Deferred.succeed(workStarted, undefined).pipe(Effect.andThen(Deferred.await(releaseWork))),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(workStarted);

    const runBusy = (dropIfBusy: boolean) =>
      Effect.gen(function* () {
        waitingForDrain = Deferred.makeUnsafe<void>();
        const fiber = yield* updater
          .updateHarness({ harness: CODEX_DRIVER, dropIfBusy })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(waitingForDrain);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("5 seconds");
        return yield* Fiber.join(fiber);
      });

    assert.isUndefined((yield* runBusy(true)).harnesses[0]?.updateState);
    const manual = (yield* runBusy(false)).harnesses[0]?.updateState;
    assert.strictEqual(manual?.status, "failed");
    assert.match(manual?.message ?? "", /Active turns or a running server/);
    assert.deepStrictEqual(calls, []);

    yield* Deferred.succeed(releaseWork, undefined);
    yield* Fiber.join(activeWork);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        HarnessInstallationGate.layer,
        layerNonWindowsPlatform,
        layerLatestVersionHttpClient("1.0.0"),
        layerMockSpawner((_command, args) => {
          calls.push(args.join(" "));
          return { stdout: "updated" };
        }),
      ),
    ),
  );
});
