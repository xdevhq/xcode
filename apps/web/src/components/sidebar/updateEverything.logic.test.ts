import {
  EnvironmentId,
  HarnessDriverKind,
  type ServerSelfUpdateCapability,
} from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  collectServerUpdateTargets,
  describeUpdateCapsule,
  finishMachineHarnesses,
  machineHarnessFailure,
  resolveUpdateRunMachineStatus,
  resolveRestoredRetry,
  runUpdateEverything,
  type UpdateEverythingMachine,
  type UpdateRunMachine,
} from "./updateEverything.logic";

function machine(
  id: string,
  serverVersion: string,
  selfUpdate: ServerSelfUpdateCapability | undefined,
  overrides: Partial<UpdateEverythingMachine> = {},
): UpdateEverythingMachine {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    serverConfig: {
      environment: {
        environmentId: EnvironmentId.make(id),
        label: id,
        platform: { os: "linux", arch: "x64" },
        serverVersion,
        capabilities: {
          repositoryIdentity: true,
          ...(selfUpdate ? { serverSelfUpdate: selfUpdate } : {}),
          ...(selfUpdate === "desktop-managed" ? { desktopAppUpdate: true } : {}),
        },
      },
      settings: { continueThreadsAfterServerUpdate: false },
    },
    connected: true,
    hostedByThisApp: false,
    canMaintain: true,
    updateState: { status: "idle" },
    ...overrides,
  };
}

// A desktop-mode server the desktop app cannot control, such as a WSL backend or an older app.
function withoutDesktopControl(base: UpdateEverythingMachine): UpdateEverythingMachine {
  return {
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      environment: {
        ...base.serverConfig!.environment,
        capabilities: { repositoryIdentity: true, serverSelfUpdate: "desktop-managed" },
      },
    },
  };
}

function refusing(
  base: UpdateEverythingMachine,
  ...targetVersions: string[]
): UpdateEverythingMachine {
  return {
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      refusedUpdates: targetVersions.map((targetVersion) => ({
        targetVersion,
        reason: "old launcher",
      })),
    },
  };
}

describe("collectServerUpdateTargets", () => {
  it("updates remote servers that can move to the target and names every skipped one", () => {
    const { targets, skipped } = collectServerUpdateTargets(
      [
        machine("this-app", "0.0.40", "desktop-managed", { hostedByThisApp: true }),
        machine("service", "0.0.40", "boot-service"),
        machine("other-desktop", "0.0.49", "desktop-managed"),
        machine("offline", "0.0.40", "boot-service", { connected: false }),
        machine("never-connected", "0.0.40", "boot-service", { serverConfig: null }),
        machine("no-scope", "0.0.40", "boot-service", { canMaintain: false }),
        machine("busy", "0.0.40", "boot-service", {
          updateState: {
            status: "running",
            stage: "downloading",
            fromVersion: "0.0.40",
            targetVersion: "0.0.50",
          },
        }),
        machine("current", "0.0.50", "boot-service"),
        machine("current-offline", "0.0.50", "boot-service", { connected: false }),
        machine("manual", "0.0.40", undefined),
        withoutDesktopControl(machine("wsl-backend", "0.0.40", "desktop-managed")),
        refusing(machine("refused", "0.0.40", "boot-service"), "0.0.50", "0.0.51"),
        refusing(machine("refused-other-release", "0.0.40", "boot-service"), "0.0.49"),
      ],
      "0.0.50",
    );

    expect(targets.map((target) => [target.serverLabel, target.targetVersion])).toEqual([
      ["service", "0.0.50"],
      ["other-desktop", "0.0.50"],
      ["refused-other-release", "0.0.50"],
    ]);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["offline", "not connected"],
      ["never-connected", "still loading"],
      ["no-scope", "no permission"],
      ["busy", "already updating"],
      ["manual", "needs a manual update"],
      ["wsl-backend", "update X Code on that machine"],
      ["refused", "old launcher"],
    ]);
  });

  it("says why a disconnected server was skipped when its connection says", () => {
    const replaced =
      "This address now runs a different X Code install (b7a4, not 0359). Remove this connection and add it again.";
    const { skipped } = collectServerUpdateTargets(
      [
        machine("replaced", "0.0.40", "boot-service", {
          connected: false,
          serverConfig: null,
          connectionError: replaced,
        }),
        machine("silent", "0.0.40", "boot-service", { connected: false, connectionError: null }),
        machine("switched-off", "0.0.40", "boot-service", {
          connected: false,
          serverConfig: null,
          turnedOff: true,
        }),
      ],
      "0.0.50",
    );

    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["replaced", replaced],
      ["silent", "not connected"],
      ["switched-off", "turned off"],
    ]);
  });

  it("skips servers whose policy refuses the update, with the policy's message", () => {
    const managed = (
      id: string,
      updates: { mode: "off" } | { mode: "auto" },
      selfUpdate: "boot-service" | "desktop-managed" = "boot-service",
    ) => {
      const base = machine(id, "0.0.40", selfUpdate);
      return {
        ...base,
        serverConfig: {
          ...base.serverConfig!,
          managedPolicy: { organization: "Example Corp", lockedSettings: [], limits: { updates } },
        },
      };
    };
    const machines = [
      managed("off", { mode: "off" }),
      managed("auto", { mode: "auto" }),
      managed("desktop-off", { mode: "off" }, "desktop-managed"),
    ];

    expect(
      collectServerUpdateTargets(machines, "0.0.50").skipped.map((entry) => [
        entry.label,
        entry.reason,
      ]),
    ).toEqual([
      ["off", "Example Corp manages X Code updates."],
      ["desktop-off", "Example Corp manages X Code updates."],
    ]);
  });
});

describe("runUpdateEverything", () => {
  const machineA = EnvironmentId.make("machine-a");
  const machineB = EnvironmentId.make("machine-b");
  const machineC = EnvironmentId.make("machine-c");

  it("still updates remote machines when the local download fails", async () => {
    const calls: string[] = [];
    const result = await runUpdateEverything({
      prepareLocal: async () => null,
      harnessMachineIds: [machineA],
      // Never reports the machine: finishing updateHarnesses must still release its server.
      updateHarnesses: async () => {
        calls.push("harnesses");
      },
      servers: [{ environmentId: machineA }],
      updateServer: async () => {
        calls.push("servers");
        return "updated";
      },
    });

    expect(calls).toEqual(["harnesses", "servers"]);
    expect(result.localVersion).toBeNull();
    expect(await Promise.all(result.servers)).toEqual(["updated"]);
  });

  it("starts each server once its own machine's harnesses and staged download finish", async () => {
    const harnessesA = Promise.withResolvers<void>();
    const harnessesB = Promise.withResolvers<void>();
    const harnessesBReported = Promise.withResolvers<void>();
    const stageB = Promise.withResolvers<void>();
    const serverStarted = new Map(
      [machineA, machineB, machineC].map((id) => [id, Promise.withResolvers<void>()] as const),
    );
    const started: EnvironmentId[] = [];
    let settled = false;

    const run = runUpdateEverything({
      prepareLocal: async () => "0.2.0",
      harnessMachineIds: [machineA, machineB],
      updateHarnesses: async (onMachineFinished) => {
        await Promise.all([
          harnessesA.promise.then(() => onMachineFinished(machineA)),
          harnessesB.promise.then(() => {
            onMachineFinished(machineB);
            harnessesBReported.resolve();
          }),
        ]);
        return "harnesses";
      },
      stageServers: () => new Map([[machineB, stageB.promise]]),
      servers: [
        { environmentId: machineA },
        { environmentId: machineB },
        { environmentId: machineC },
      ],
      updateServer: async ({ environmentId }) => {
        started.push(environmentId);
        serverStarted.get(environmentId)!.resolve();
        return environmentId;
      },
    }).then((outcome) => {
      settled = true;
      return outcome;
    });

    await serverStarted.get(machineC)!.promise;
    harnessesB.resolve();
    await harnessesBReported.promise;
    expect(started).toEqual([machineC]);

    stageB.reject(new Error("stage failed"));
    await serverStarted.get(machineB)!.promise;
    expect(started).toEqual([machineC, machineB]);
    expect(settled).toBe(false);

    harnessesA.resolve();
    const outcome = await run;
    expect(started).toEqual([machineC, machineB, machineA]);
    expect(outcome.localVersion).toBe("0.2.0");
    expect(await Promise.all(outcome.servers)).toEqual([machineA, machineB, machineC]);
  });

  it("skips gated servers and waits for started ones when provider updates fail", async () => {
    const startedB = Promise.withResolvers<void>();
    const finishB = Promise.withResolvers<void>();
    const failHarnesses = Promise.withResolvers<void>();
    const started: EnvironmentId[] = [];
    let bDone = false;

    const run = runUpdateEverything({
      prepareLocal: async () => null,
      harnessMachineIds: [machineA],
      updateHarnesses: async () => {
        await failHarnesses.promise;
        throw new Error("harnesses failed");
      },
      servers: [{ environmentId: machineA }, { environmentId: machineB }],
      updateServer: async ({ environmentId }) => {
        started.push(environmentId);
        startedB.resolve();
        await finishB.promise;
        bDone = true;
        return environmentId;
      },
    }).then(
      () => null,
      (error: unknown) => ({ error, bDone }),
    );

    await startedB.promise;
    failHarnesses.resolve();
    // A macrotask turn lets a fail-fast rejection settle before B finishes.
    await new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        resolve();
      };
      channel.port2.postMessage(undefined);
    });
    finishB.resolve();
    expect(await run).toMatchObject({ error: new Error("harnesses failed"), bDone: true });
    expect(started).toEqual([machineB]);
  });
});

describe("resolveRestoredRetry", () => {
  // A row the relaunched app rebuilt from its saved handoff: no target, only the version.
  const restored = (id: string): UpdateRunMachine => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    updatesHarnesses: false,
    server: null,
    handedOffVersion: "0.1.12",
    startedAt: 0,
    result: "failed",
    failure: "Not back after 32 minutes",
    harnessFailure: null,
  });

  it("rebuilds the target from the server as it is now, so the capsule offers Retry", () => {
    const retry = resolveRestoredRetry(restored("remote"), [
      machine("other", "0.1.10", "boot-service"),
      machine("remote", "0.1.10", "boot-service"),
    ]);
    expect(retry).toEqual({
      environmentId: "remote",
      serverLabel: "remote",
      selfUpdate: "boot-service",
      installation: undefined,
      desktopAppUpdate: false,
      targetVersion: "0.1.12",
    });
    const run = { localVersion: null, phase: "updating" as const, restartAt: null, machines: [] };
    const view = { machine: restored("remote"), status: "failed" as const, restoredRetry: retry };
    expect(describeUpdateCapsule(run, [view], null, 0).action).toBe("retry");
    expect(describeUpdateCapsule(run, [{ ...view, restoredRetry: null }], null, 0).action).toBe(
      "dismiss",
    );
  });
});

it("settles provider-only rows independently and keeps pending server work visible", () => {
  const row: UpdateRunMachine = {
    environmentId: EnvironmentId.make("fast"),
    label: "Fast",
    updatesHarnesses: true,
    server: null,
    handedOffVersion: null,
    startedAt: 0,
    result: null,
    failure: null,
    harnessFailure: null,
  };
  expect(resolveUpdateRunMachineStatus(row, { status: "idle" })).toBe("harnesses");
  expect(finishMachineHarnesses(row, null)).toMatchObject({
    result: "done",
    updatesHarnesses: false,
  });
  const failure = machineHarnessFailure([
    { status: "failed", line: "offline" },
    { status: "updated", driver: HarnessDriverKind.make("codex"), message: null },
    { status: "interrupted" },
  ]);
  expect(machineHarnessFailure([{ status: "interrupted" }])).toBe("Harness update interrupted");
  expect(finishMachineHarnesses(row, failure)).toMatchObject({
    result: "failed",
    failure: "offline",
  });
  const server = {
    environmentId: row.environmentId,
    serverLabel: row.label,
    selfUpdate: "boot-service" as const,
    desktopAppUpdate: false,
    targetVersion: "0.1.12",
  };
  const pending = finishMachineHarnesses({ ...row, server }, failure);
  expect(resolveUpdateRunMachineStatus(pending, { status: "idle" })).toBe("waiting");
  expect(pending).toMatchObject({
    result: null,
    updatesHarnesses: false,
    harnessFailure: "offline",
    server,
  });
});
