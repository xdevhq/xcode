import { managedUpdatesDenial } from "@xcode/client-runtime/contract-labels";
import { type ServerUpdateState, refusedUpdateReason } from "@xcode/client-runtime/state/server";
import {
  type EnvironmentId,
  HARNESS_DISPLAY_NAMES,
  type HarnessDriverKind,
  type ServerConfig,
} from "@xcode/contracts";
import { formatConjunctionList } from "@xcode/client-runtime/list-format";
import { getLocale, type M, mSource, msg, plural, part } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import {
  resolveServerSelfUpdateCapability,
  resolveVersionMismatch,
  supportsDesktopAppUpdate,
} from "~/versionSkew";
import {
  countUpdatedHarnesses,
  type HarnessUpdateRunOutcome,
} from "@xcode/client-runtime/harness-update-all";
import type { ServerUpdateOutcome, ServerUpdateTarget } from "../ServerUpdateAction";

export interface UpdateEverythingMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverConfig: {
    readonly environment: ServerConfig["environment"];
    readonly settings: Pick<ServerConfig["settings"], "continueThreadsAfterServerUpdate">;
    readonly managedPolicy?: ServerConfig["managedPolicy"];
    readonly refusedUpdates?: NonNullable<ServerConfig["refusedUpdates"]>;
  } | null;
  readonly connected: boolean;
  /** Why the connection is down, when it says, in the active language. */
  readonly connectionError?: string | null;
  /** The saved connection is switched off in Settings, so it never connects. */
  readonly turnedOff?: boolean;
  readonly hostedByThisApp: boolean;
  readonly canMaintain: boolean;
  readonly updateState: ServerUpdateState;
}

export interface RestartingMachine {
  readonly environmentId: EnvironmentId;
  readonly continuesThreads: boolean;
}

export function collectRestartingMachines(
  machines: ReadonlyArray<UpdateEverythingMachine>,
  servers: ReadonlyArray<Pick<ServerUpdateTarget, "environmentId">>,
  installsLocal: boolean,
): RestartingMachine[] {
  const updated = new Set(servers.map((server) => server.environmentId));
  return machines.flatMap((machine) => {
    const config = machine.serverConfig;
    if (
      config === null ||
      !machine.connected ||
      !(updated.has(machine.environmentId) || (installsLocal && machine.hostedByThisApp))
    ) {
      return [];
    }
    return [
      {
        environmentId: machine.environmentId,
        continuesThreads: config.settings.continueThreadsAfterServerUpdate === true,
      },
    ];
  });
}

export interface SkippedMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly reason: string;
}

// Desktop servers without the desktop control fd (older apps, WSL backends: wsl.exe cannot pass
// fds) cannot be updated from here, and their desktop app is not necessarily the stale part.
const UPDATE_ON_THAT_MACHINE = msg("update X Code on that machine");

/** Skip current and app-hosted servers; the latter update with the app and would relaunch mid-run.
 * Desktop-managed servers use their own feed. Each server's updater checks that it can install the
 * release before it restarts, so no registry precheck runs here. */
export function collectServerUpdateTargets(
  machines: ReadonlyArray<UpdateEverythingMachine>,
  targetVersion: string,
  resolve: MessageResolver = mSource,
): {
  readonly targets: ServerUpdateTarget[];
  readonly skipped: SkippedMachine[];
  /** A server refused this release itself, so nothing else tells the user it is behind. */
  readonly hasRefusal: boolean;
} {
  const targets: ServerUpdateTarget[] = [];
  const skipped: SkippedMachine[] = [];
  let hasRefusal = false;
  for (const machine of machines) {
    const config = machine.serverConfig;
    if (machine.hostedByThisApp) continue;
    if (
      config !== null &&
      resolveVersionMismatch(config.environment.serverVersion, targetVersion) === null
    ) {
      continue;
    }
    const skip = (reason: string) =>
      skipped.push({ environmentId: machine.environmentId, label: machine.label, reason });
    const unavailable = unavailableReason(machine, resolve);
    if (config === null || unavailable !== null) {
      skip(unavailable ?? resolve(msg("not connected")));
      continue;
    }
    const selfUpdate = resolveServerSelfUpdateCapability(config);
    // The server refuses these with the same message; say so before the run instead of after.
    const managedDenial = managedUpdatesDenial(config.managedPolicy, resolve);
    if (managedDenial !== undefined) {
      skip(managedDenial);
      continue;
    }
    const desktopAppUpdate = supportsDesktopAppUpdate(config);
    if (selfUpdate === null) {
      skip(resolve(msg("needs a manual update")));
      continue;
    }
    if (selfUpdate === "desktop-managed" && !desktopAppUpdate) {
      skip(resolve(UPDATE_ON_THAT_MACHINE));
      continue;
    }
    const refusal = refusedUpdateReason(config, targetVersion);
    if (refusal !== null) {
      skip(refusal);
      hasRefusal = true;
      continue;
    }
    const target: ServerUpdateTarget = {
      environmentId: machine.environmentId,
      serverLabel: machine.label,
      selfUpdate,
      installation: config.environment.capabilities.serverInstallation,
      desktopAppUpdate,
      targetVersion,
    };
    targets.push(target);
  }
  return { targets, skipped, hasRefusal };
}

function unavailableReason(
  machine: UpdateEverythingMachine,
  resolve: MessageResolver,
): string | null {
  if (machine.turnedOff === true) {
    return resolve(
      msg({ context: "why a server update was skipped: its saved connection is off" })`turned off`,
    );
  }
  if (!machine.connected) return machine.connectionError ?? resolve(msg("not connected"));
  if (machine.serverConfig === null)
    return resolve(
      msg({
        context: "why a server update was skipped: its settings have not arrived yet",
      })`still loading`,
    );
  if (!machine.canMaintain) return resolve(msg("no permission"));
  if (machine.updateState.status === "running") return resolve(msg("already updating"));
  return null;
}

export interface UpdateEverythingSteps<
  Providers,
  Server extends { readonly environmentId: EnvironmentId },
  ServerResult,
> {
  readonly prepareLocal: () => Promise<string | null>;
  readonly harnessMachineIds: ReadonlyArray<EnvironmentId>;
  readonly updateHarnesses: (
    onMachineFinished: (environmentId: EnvironmentId) => void,
  ) => Promise<Providers>;
  readonly stageServers?: () => ReadonlyMap<EnvironmentId, Promise<unknown>>;
  readonly servers: ReadonlyArray<Server>;
  readonly updateServer: (server: Server) => Promise<ServerResult>;
  readonly waitForServerHandoff?: (
    server: Server,
    finished: Promise<ServerResult>,
  ) => Promise<void>;
}

/** Each server starts as soon as its own machine's providers (and any staged download) finish.
 * Keep the prepared desktop version through server handoff so a later poll cannot substitute
 * another build during the countdown. */
export async function runUpdateEverything<
  Providers,
  Server extends { readonly environmentId: EnvironmentId },
  ServerResult,
>(
  steps: UpdateEverythingSteps<Providers, Server, ServerResult>,
): Promise<{
  readonly localVersion: string | null;
  readonly harnesses: Providers;
  readonly servers: ReadonlyArray<Promise<ServerResult>>;
}> {
  const staged = new Map(
    Array.from(steps.stageServers?.() ?? [], ([id, stage]) => [id, stage.catch(() => undefined)]),
  );
  const harnessGates = new Map(
    steps.harnessMachineIds.map((id) => [id, Promise.withResolvers<boolean>()] as const),
  );
  const serverRuns = steps.servers.map((server) => {
    const gate = harnessGates.get(server.environmentId);
    const started = (async (): Promise<{ readonly finished: Promise<ServerResult> } | null> => {
      if (gate !== undefined && !(await gate.promise)) return null;
      await staged.get(server.environmentId);
      return { finished: Promise.resolve().then(() => steps.updateServer(server)) };
    })();
    const handoff = started.then(async (run) => {
      if (run === null) return;
      if (steps.waitForServerHandoff) {
        await steps.waitForServerHandoff(server, run.finished);
      } else {
        await run.finished;
      }
    });
    return { started, handoff };
  });
  const harnessesPromise = Promise.resolve()
    .then(() =>
      steps.updateHarnesses((environmentId) => {
        harnessGates.get(environmentId)?.resolve(true);
      }),
    )
    .then(
      (harnesses) => {
        for (const gate of harnessGates.values()) gate.resolve(true);
        return harnesses;
      },
      (error: unknown) => {
        for (const gate of harnessGates.values()) gate.resolve(false);
        throw error;
      },
    );
  const localPromise = Promise.resolve().then(() => steps.prepareLocal());
  const [localOutcome, harnessesOutcome, handoffsOutcome] = await Promise.allSettled([
    localPromise,
    harnessesPromise,
    Promise.all(serverRuns.map(({ handoff }) => handoff)),
  ]);
  if (
    localOutcome.status === "rejected" ||
    harnessesOutcome.status === "rejected" ||
    handoffsOutcome.status === "rejected"
  ) {
    await Promise.allSettled(serverRuns.map(({ started }) => started.then((run) => run?.finished)));
    if (localOutcome.status === "rejected") throw localOutcome.reason;
    if (harnessesOutcome.status === "rejected") throw harnessesOutcome.reason;
    if (handoffsOutcome.status === "rejected") throw handoffsOutcome.reason;
  }
  const startedServers = await Promise.all(serverRuns.map(({ started }) => started));
  return {
    localVersion: localOutcome.value,
    harnesses: harnessesOutcome.value,
    servers: startedServers.flatMap((run) => (run === null ? [] : [run.finished])),
  };
}

export type UpdateRunMachineStatus =
  | "harnesses"
  | "waiting"
  | "downloading"
  | "restarting"
  | "done"
  | "failed";

export interface UpdateRunMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly updatesHarnesses: boolean;
  readonly server: ServerUpdateTarget | null;
  readonly handedOffVersion: string | null;
  readonly startedAt: number;
  readonly result: "done" | "failed" | null;
  readonly failure: string | null;
  readonly harnessFailure: string | null;
}

export interface UpdateEverythingRun {
  readonly localVersion: string | null;
  readonly phase: "updating" | "countdown" | "installing";
  readonly restartAt: number | null;
  readonly machines: ReadonlyArray<UpdateRunMachine>;
}

export function machineHarnessFailure(
  outcomes: readonly HarnessUpdateRunOutcome[],
  resolve: MessageResolver = mSource,
): string | null {
  const failed = outcomes.find((outcome) => outcome.status === "failed");
  if (failed) return failed.line;
  return outcomes.some((outcome) => outcome.status === "interrupted")
    ? resolve(msg("Harness update interrupted"))
    : null;
}

export function finishMachineHarnesses(
  machine: UpdateRunMachine,
  failure: string | null,
): UpdateRunMachine {
  if (machine.server !== null) {
    return { ...machine, updatesHarnesses: false, harnessFailure: failure };
  }
  return {
    ...machine,
    updatesHarnesses: false,
    result: failure === null ? "done" : "failed",
    failure,
  };
}

export function resolveUpdateRunMachineStatus(
  machine: UpdateRunMachine,
  serverState: ServerUpdateState,
): UpdateRunMachineStatus {
  if (machine.result !== null) return machine.result;
  if (machine.handedOffVersion !== null) return "restarting";
  if (machine.updatesHarnesses) return "harnesses";
  if (machine.server !== null && serverState.status === "running") {
    return serverState.stage === "resuming" ? "restarting" : "downloading";
  }
  return "waiting";
}

/** "current": the server already runs the target, so retrying it only settles the row. */
export type RestoredRetry = ServerUpdateTarget | "current";

/** A row restored after this app relaunched keeps only its target version, so its retry is
 * rebuilt from the server as it is now, as the dialog would. Null when there is nothing to retry. */
export function resolveRestoredRetry(
  machine: UpdateRunMachine,
  machines: ReadonlyArray<UpdateEverythingMachine>,
  m: M = mSource,
): RestoredRetry | null {
  const targetVersion = machine.handedOffVersion;
  if (machine.result !== "failed" || machine.server !== null || targetVersion === null) return null;
  const current = machines.find(({ environmentId }) => environmentId === machine.environmentId);
  if (current === undefined) return null;
  const config = current.serverConfig;
  if (
    current.connected &&
    config !== null &&
    resolveVersionMismatch(config.environment.serverVersion, targetVersion) === null
  ) {
    return "current";
  }
  return collectServerUpdateTargets([current], targetVersion, m).targets[0] ?? null;
}

export function isServerUpdateHandedOff(state: ServerUpdateState): boolean {
  return state.status === "running" && state.stage === "resuming";
}

export function closeFinishedUpdateRun(run: UpdateEverythingRun): UpdateEverythingRun | null {
  return run.phase === "updating" &&
    run.localVersion === null &&
    run.machines.every((machine) => machine.result === "done")
    ? null
    : run;
}

const UPDATE_SLOW_AFTER_MS = 3 * 60 * 1000;

export function formatUpdateElapsed(ms: number, resolve: MessageResolver = mSource): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return resolve(msg("<1m"));
  if (minutes < 60) return resolve(msg`${{ minutes }}m`);
  return resolve(msg`${{ hours: Math.floor(minutes / 60) }}h ${{ minutes: minutes % 60 }}m`);
}

export interface UpdateRunMachineView {
  readonly machine: UpdateRunMachine;
  readonly status: UpdateRunMachineStatus;
  readonly restoredRetry: RestoredRetry | null;
}

export type UpdateRunLocalState =
  | { readonly status: "downloading"; readonly percent: number | null }
  | { readonly status: "waiting" }
  | null;

export interface UpdateCapsuleView {
  readonly tone: "default" | "slow" | "failed";
  readonly label: string;
  readonly slow?: { readonly status: string; readonly elapsed: string };
  readonly action: "later" | "retry" | "dismiss" | null;
}

const isActive = (status: UpdateRunMachineStatus) => status !== "done" && status !== "failed";

export function describeUpdateCapsule(
  run: UpdateEverythingRun,
  machines: ReadonlyArray<UpdateRunMachineView>,
  local: UpdateRunLocalState,
  now: number,
  resolve: MessageResolver = mSource,
): UpdateCapsuleView {
  if (run.phase === "countdown" && run.restartAt !== null) {
    const seconds = Math.max(0, Math.ceil((run.restartAt - now) / 1000));
    return {
      tone: "default",
      label: resolve(msg`Restart in ${{ seconds }}s`),
      action: "later",
    };
  }
  if (run.phase === "installing") {
    return { tone: "default", label: resolve(msg("Restarting…")), action: null };
  }
  const active = machines.filter(({ status }) => isActive(status) && status !== "waiting");
  const slowest = active.toSorted((a, b) => a.machine.startedAt - b.machine.startedAt)[0];
  if (slowest && now - slowest.machine.startedAt >= UPDATE_SLOW_AFTER_MS) {
    return {
      tone: "slow",
      label: slowest.machine.label,
      slow: {
        status: resolve(RUN_STATUS_LABELS[slowest.status]),
        elapsed: formatUpdateElapsed(now - slowest.machine.startedAt, resolve),
      },
      action: null,
    };
  }
  const done = machines.filter(({ status }) => status === "done").length;
  if (machines.some(({ status }) => isActive(status))) {
    return {
      tone: "default",
      label: resolve(msg`${{ done }} of ${{ total: machines.length }} updated`),
      action: null,
    };
  }
  if (local?.status === "downloading") {
    return {
      tone: "default",
      label:
        local.percent === null
          ? resolve(msg("Downloading"))
          : resolve(msg`Downloading ${{ percent: Math.floor(local.percent) }}%`),
      action: null,
    };
  }
  const failed = machines.filter(({ status }) => status === "failed");
  if (failed.length > 0) {
    return {
      tone: "failed",
      label:
        failed.length === 1
          ? resolve(msg`${{ machine: failed[0]!.machine.label }} failed`)
          : resolve(
              msg`${plural(
                { count: failed.length },
                {
                  one: part`${{ count: failed.length }} failed`,
                  other: part`${{ count: failed.length }} failed`,
                },
              )}`,
            ),
      action: failed.some(
        ({ machine, restoredRetry }) => machine.server !== null || restoredRetry !== null,
      )
        ? "retry"
        : "dismiss",
    };
  }
  return {
    tone: "default",
    label: resolve(msg`${{ done }} of ${{ total: machines.length }} updated`),
    action: null,
  };
}

/** `msg()` strings: resolve them with `m` or `useMessages()` where they show. */
export const RUN_STATUS_LABELS: Record<UpdateRunMachineStatus, string> = {
  harnesses: msg("updating harnesses"),
  waiting: msg("waiting"),
  downloading: msg("downloading"),
  restarting: msg("restarting"),
  done: msg("done"),
  failed: msg("failed"),
};

export interface UpdateEverythingResult {
  readonly localVersion: string | null;
  readonly updatedServers: number;
  readonly updatedHarnesses: number;
  readonly failures: ReadonlyArray<string>;
  readonly restarting: ReadonlyArray<string>;
}

export function collectUpdateEverythingResult(
  input: {
    readonly localVersion: string | null;
    readonly localFailures: ReadonlyArray<string>;
    readonly servers: ReadonlyArray<{
      readonly label: string;
      readonly outcome: ServerUpdateOutcome;
    }>;
    readonly harnesses: ReadonlyArray<HarnessUpdateRunOutcome>;
  },
  m: M,
): UpdateEverythingResult {
  return {
    localVersion: input.localVersion,
    updatedServers: input.servers.filter(({ outcome }) => outcome.status === "updated").length,
    updatedHarnesses: countUpdatedHarnesses(input.harnesses),
    restarting: [],
    failures: [
      ...input.localFailures.map((failure) => m(msg`This app: ${{ failure }}`)),
      ...input.servers.flatMap(({ label, outcome }) =>
        outcome.status === "failed" ? [`${label}: ${outcome.message}`] : [],
      ),
      ...input.harnesses.flatMap((outcome) => (outcome.status === "failed" ? [outcome.line] : [])),
    ],
  };
}

export function getUpdateEverythingToastView(
  result: UpdateEverythingResult,
  appVersion: string,
  m: MessageResolver,
): {
  readonly type: "success" | "error";
  readonly title: string;
  readonly description?: string;
} | null {
  const updated = updateTargetsSentence(
    "updated",
    {
      app: result.localVersion !== null && result.localVersion === appVersion,
      servers: result.updatedServers,
      harnesses: result.updatedHarnesses,
    },
    m,
  );
  const machines = formatConjunctionList(result.restarting, getLocale(), m);
  const restarting =
    result.restarting.length === 0
      ? []
      : [
          m(
            msg`${plural(
              { count: result.restarting.length },
              {
                one: part`${{ machines }} is still restarting.`,
                other: part`${{ machines }} are still restarting.`,
              },
            )}`,
          ),
        ];
  if (result.failures.length === 0) {
    if (updated === null) return null;
    return {
      type: "success",
      title: updated,
      ...(restarting.length === 0 ? {} : { description: restarting.join("\n") }),
    };
  }
  return {
    type: "error",
    title: updated === null ? m(msg("Update failed")) : updated,
    description: [...result.failures, ...restarting].join("\n"),
  };
}

export interface UpdateEverythingPlan {
  readonly localVersion: string | null;
  /** Machines whose servers this app hosts; this app's update restarts them. */
  readonly localMachines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly servers: ReadonlyArray<
    Pick<ServerUpdateTarget, "environmentId" | "serverLabel" | "selfUpdate" | "targetVersion">
  >;
  readonly harnessMachines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly candidates: ReadonlyArray<{ readonly driver: HarnessDriverKind }>;
  }>;
  readonly skipped: ReadonlyArray<SkippedMachine>;
}

export interface UpdateEverythingRow {
  readonly environmentId: EnvironmentId | null;
  readonly label: string;
  readonly app: "this-app" | "server" | "desktop-app" | null;
  readonly skipped: string | null;
  readonly harnesses: ReadonlyArray<string>;
}

/** "Update this app, 2 servers, and 3 providers" as one sentence per combination; null when nothing. */
function updateTargetsSentence(
  verb: "update" | "updated",
  targets: {
    readonly app: boolean;
    readonly servers: number;
    readonly harnesses: number;
    readonly harnessMachines?: number;
  },
  resolve: MessageResolver,
): string | null {
  const { app, servers, harnesses } = targets;
  const update = verb === "update";
  if (app && servers > 0 && harnesses > 0) {
    return update
      ? resolve(
          msg`Update this app, ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}, and ${plural(
            { harnesses },
            {
              one: part`${{ harnesses }} harness`,
              other: part`${{ harnesses }} harnesses`,
            },
          )}`,
        )
      : resolve(
          msg`Updated this app, ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}, and ${plural(
            { harnesses },
            {
              one: part`${{ harnesses }} harness`,
              other: part`${{ harnesses }} harnesses`,
            },
          )}`,
        );
  }
  if (app && servers > 0) {
    return update
      ? resolve(
          msg`Update this app and ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}`,
        )
      : resolve(
          msg`Updated this app and ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}`,
        );
  }
  if (app && harnesses > 0) {
    return update
      ? resolve(
          msg`Update this app and ${plural(
            { harnesses },
            {
              one: part`${{ harnesses }} harness`,
              other: part`${{ harnesses }} harnesses`,
            },
          )}`,
        )
      : resolve(
          msg`Updated this app and ${plural(
            { harnesses },
            {
              one: part`${{ harnesses }} harness`,
              other: part`${{ harnesses }} harnesses`,
            },
          )}`,
        );
  }
  if (servers > 0 && harnesses > 0) {
    return update
      ? resolve(
          msg`Update ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )} and ${plural(
            { harnesses },
            {
              one: part`${{ harnesses }} harness`,
              other: part`${{ harnesses }} harnesses`,
            },
          )}`,
        )
      : resolve(
          msg`Updated ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )} and ${plural(
            { harnesses },
            {
              one: part`${{ harnesses }} harness`,
              other: part`${{ harnesses }} harnesses`,
            },
          )}`,
        );
  }
  if (app) return update ? resolve(msg("Update this app")) : resolve(msg("Updated this app"));
  if (servers > 0) {
    return update
      ? resolve(
          msg`Update ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}`,
        )
      : resolve(
          msg`Updated ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}`,
        );
  }
  if (harnesses > 0) {
    const machines = targets.harnessMachines ?? 0;
    if (update && machines > 1) {
      return resolve(
        msg`Update ${plural(
          { harnesses },
          {
            one: part`${{ harnesses }} harness`,
            other: part`${{ harnesses }} harnesses`,
          },
        )} on ${plural(
          { machines },
          {
            one: part`${{ machines }} machine`,
            other: part`${{ machines }} machines`,
          },
        )}`,
      );
    }
    return update
      ? resolve(
          msg`Update ${plural(
            { harnesses },
            {
              one: part`${{ harnesses }} harness`,
              other: part`${{ harnesses }} harnesses`,
            },
          )}`,
        )
      : resolve(
          msg`Updated ${plural(
            { harnesses },
            {
              one: part`${{ harnesses }} harness`,
              other: part`${{ harnesses }} harnesses`,
            },
          )}`,
        );
  }
  return null;
}

/** One row per machine: this app's machines first, then servers, harness-only, and skipped. */
export function describeUpdateEverything(
  plan: UpdateEverythingPlan,
  resolve: MessageResolver = mSource,
): {
  readonly summary: string;
  readonly version: string | null;
  readonly harnessCount: number;
  readonly rows: ReadonlyArray<UpdateEverythingRow>;
} {
  const rows = new Map<EnvironmentId | null, UpdateEverythingRow>();
  const update = (
    environmentId: EnvironmentId | null,
    label: string,
    change: Partial<UpdateEverythingRow>,
  ) => {
    const row = rows.get(environmentId) ?? {
      environmentId,
      label,
      app: null,
      skipped: null,
      harnesses: [],
    };
    rows.set(environmentId, { ...row, ...change });
  };
  if (plan.localVersion) {
    if (plan.localMachines.length === 0) {
      update(null, resolve(msg("This app")), { app: "this-app" });
    }
    for (const machine of plan.localMachines) {
      update(machine.environmentId, machine.label, { app: "this-app" });
    }
  }
  for (const server of plan.servers) {
    update(server.environmentId, server.serverLabel, {
      app: server.selfUpdate === "desktop-managed" ? "desktop-app" : "server",
    });
  }
  const drivers = new Set<HarnessDriverKind>();
  for (const machine of plan.harnessMachines) {
    const harnesses = machine.candidates.map(({ driver }) => {
      drivers.add(driver);
      return HARNESS_DISPLAY_NAMES[driver] ?? driver;
    });
    update(machine.environmentId, machine.label, { harnesses });
  }
  for (const machine of plan.skipped) {
    update(machine.environmentId, machine.label, { skipped: machine.reason });
  }

  const harnessCount = drivers.size;
  const summary =
    updateTargetsSentence(
      "update",
      {
        app: Boolean(plan.localVersion),
        servers: plan.servers.length,
        harnesses: harnessCount,
        harnessMachines: plan.harnessMachines.length,
      },
      resolve,
    ) ?? resolve(msg`Update ${{ items: "" }}`);

  return {
    summary,
    version:
      plan.localVersion ??
      plan.servers.find((server) => server.selfUpdate !== "desktop-managed")?.targetVersion ??
      null,
    harnessCount,
    rows: Array.from(rows.values()),
  };
}
