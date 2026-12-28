import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type EnvironmentTheme,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerLifecycleLegacyThreadMigrationPayload,
  type ServerLifecycleWelcomePayload,
  type ServerHarness,
  type ServerSettings,
} from "@xcode/contracts";
import {
  AVAILABLE_CONNECTION_STATE,
  presentConnectionState,
  type EnvironmentPresentation,
} from "@xcode/client-runtime/connection";
import { createServerEnvironmentAtoms } from "@xcode/client-runtime/state/server";
import { createOutdatedServerUpdateCommand } from "@xcode/client-runtime/state/outdatedServerUpdate";
import { createEnvironmentServerConfigsAtom } from "@xcode/client-runtime/state/shell";
import { mergeWithDefaultKeybindings } from "@xcode/shared/keybindings";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { isConnectedWithConfig } from "../components/settings/scopedSettings";
import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentAtomList } from "./environmentAtomList";
import { primaryEnvironmentIdAtom, localEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentSession } from "./session";
import { reuseHarnessesIgnoringCheckedAt } from "./serverHarnesses.logic";
import { reuseHarnessUpdateCandidates } from "../components/HarnessUpdateLaunchNotification.logic";
import type { HarnessUpdateCandidate } from "@xcode/client-runtime/harness-update-all";
import { uncheckedHarnessNames } from "@xcode/client-runtime/harness-update-all";

export const serverEnvironment = createServerEnvironmentAtoms(connectionAtomRuntime, {
  initialConfigValueAtom: environmentSession.initialConfigValueAtom,
  omitRefreshedHarnesses: true,
});
export const environmentUpdateStatesAtom = environmentAtomList(
  "web-environment-update-states",
  serverEnvironment.updateStateAtom,
);
export const updateOutdatedServer = createOutdatedServerUpdateCommand(connectionAtomRuntime);
export const environmentServerConfigsAtom = createEnvironmentServerConfigsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

interface PrimaryServerState {
  readonly config: ServerConfig | null;
  readonly latestEvent: ServerConfigStreamEvent | null;
  readonly welcome: ServerLifecycleWelcomePayload | null;
}

export const EMPTY_SERVER_HARNESSES: ReadonlyArray<ServerHarness> = [];
const EMPTY_PRIMARY_SERVER_STATE: PrimaryServerState = {
  config: null,
  latestEvent: null,
  welcome: null,
};

const primaryServerStateAtom = Atom.make((get): PrimaryServerState => {
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null) {
    return EMPTY_PRIMARY_SERVER_STATE;
  }

  const target = { environmentId, input: {} };
  const configProjection = AsyncResult.getOrElse(
    get(serverEnvironment.configProjection(target)),
    () => null,
  );
  const welcome = AsyncResult.getOrElse(get(serverEnvironment.welcome(target)), () => null);

  return {
    config: get(serverEnvironment.configValueAtom(environmentId)),
    // A cached snapshot can carry keybinding issues the user fixed while the app was closed.
    latestEvent: configProjection?.source === "live" ? configProjection.latestEvent : null,
    welcome,
  };
}).pipe(Atom.withLabel("web-primary-server-state"));

export const primaryServerConfigAtom = Atom.make(
  (get): ServerConfig | null => get(primaryServerStateAtom).config,
).pipe(Atom.withLabel("web-primary-server-config"));

// The config cache can outlive the session and predate an opt-out, so nothing is allowed until
// this session has its own config. From then on the server's current permission counts, so a
// host that goes from Off to Minimal resumes tracing without a reload.
const primaryRelayTracingSessionAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  const initial =
    environmentId === null ? null : get(environmentSession.initialConfigValueAtom(environmentId));
  // Only the observability part counts: other parts of the config change without a new session.
  const live = get(primaryServerConfigAtom)?.observability ?? null;
  const previous = Option.getOrNull(
    get.self<{
      readonly initial: ServerConfig | null;
      readonly staleLive: ServerConfig["observability"] | null;
      readonly allowed: boolean | null;
    }>(),
  );
  if (initial === null) return { initial, staleLive: live, allowed: null };
  // A new session starts from its own config. The live config it finds can be the last value of
  // the session before, so it counts only after it changes.
  if (previous?.initial !== initial) {
    return {
      initial,
      staleLive: live,
      // A live Off counts at once, also when it may be the last value of the session before.
      allowed:
        initial.observability.relayTracingAllowed !== false && live?.relayTracingAllowed !== false,
    };
  }
  if (live === null || live === previous.staleLive) return previous;
  return { initial, staleLive: null, allowed: live.relayTracingAllowed !== false };
}).pipe(Atom.withLabel("web-primary-relay-tracing-session"));

export const primaryRelayTracingAllowedAtom = Atom.make(
  (get): boolean | null => get(primaryRelayTracingSessionAtom).allowed,
).pipe(Atom.withLabel("web-primary-relay-tracing-allowed"));

export const primaryServerConfigEventAtom = Atom.make(
  (get): ServerConfigStreamEvent | null => get(primaryServerStateAtom).latestEvent,
).pipe(Atom.withLabel("web-primary-server-config-event"));

export const primaryServerWelcomeAtom = Atom.make(
  (get): ServerLifecycleWelcomePayload | null => get(primaryServerStateAtom).welcome,
).pipe(Atom.withLabel("web-primary-server-welcome"));

export const primaryServerLegacyThreadMigrationAtom = Atom.make(
  (get): ServerLifecycleLegacyThreadMigrationPayload | null => {
    const environmentId = get(primaryEnvironmentIdAtom);
    if (environmentId === null) {
      return null;
    }
    return AsyncResult.getOrElse(
      get(serverEnvironment.legacyThreadMigration({ environmentId, input: {} })),
      () => null,
    );
  },
).pipe(Atom.withLabel("web-primary-server-legacy-thread-migration"));

export const primaryServerSettingsAtom = Atom.make(
  (get): ServerSettings => get(primaryServerConfigAtom)?.settings ?? DEFAULT_SERVER_SETTINGS,
).pipe(Atom.withLabel("web-primary-server-settings"));

export const primaryServerHarnessesAtom = Atom.make(
  (get): ReadonlyArray<ServerHarness> =>
    get(primaryServerConfigAtom)?.harnesses ?? EMPTY_SERVER_HARNESSES,
).pipe(Atom.withLabel("web-primary-server-harnesses"));

/** Without a primary, global shortcuts follow unscoped Settings. */
export function createShortcutKeybindingsAtom(input: {
  readonly primaryEnvironmentIdAtom: Atom.Atom<EnvironmentId | null>;
  readonly localEnvironmentIdAtom: Atom.Atom<EnvironmentId | null>;
  readonly primaryConfigAtom: Atom.Atom<ServerConfig | null>;
  readonly environmentsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, Pick<EnvironmentPresentation, "connection" | "serverConfig">>
  >;
}) {
  // Selected before merging, so unrelated config updates keep the merged array.
  const customAtom = Atom.make((get) => {
    if (get(input.primaryEnvironmentIdAtom) !== null) {
      // A primary stays authoritative while its config loads.
      return get(input.primaryConfigAtom)?.keybindings ?? null;
    }
    const environments = get(input.environmentsAtom);
    const localEnvironmentId = get(input.localEnvironmentIdAtom);
    const local = localEnvironmentId === null ? undefined : environments.get(localEnvironmentId);
    const source =
      local !== undefined && isConnectedWithConfig(local)
        ? local
        : [...environments.values()].find(isConnectedWithConfig);
    return source?.serverConfig?.keybindings ?? null;
  });
  return Atom.make((get): ServerConfig["keybindings"] =>
    mergeWithDefaultKeybindings(get(customAtom) ?? []),
  );
}

// Settings' presentations import this module; mirror their catalog order and
// connection presentation here to avoid a cycle.
const environmentConnectionsAtom = Atom.make((get) => {
  const environments = new Map<
    EnvironmentId,
    Pick<EnvironmentPresentation, "connection" | "serverConfig">
  >();
  for (const [environmentId, entry] of get(environmentCatalog.catalogValueAtom).entries) {
    const state = AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(environmentId)),
      () => AVAILABLE_CONNECTION_STATE,
    );
    environments.set(environmentId, {
      connection:
        entry.unsupportedReason === undefined
          ? presentConnectionState(state)
          : { phase: "unsupported", error: entry.unsupportedReason, traceId: null },
      serverConfig: get(serverEnvironment.configValueAtom(environmentId)),
    });
  }
  return environments;
});

export const primaryServerKeybindingsAtom = createShortcutKeybindingsAtom({
  primaryEnvironmentIdAtom,
  localEnvironmentIdAtom,
  primaryConfigAtom: primaryServerConfigAtom,
  environmentsAtom: environmentConnectionsAtom,
}).pipe(Atom.withLabel("web-primary-server-keybindings"));

const EMPTY_ENVIRONMENT_THEMES: ReadonlyArray<EnvironmentTheme> = [];

const themeServerConfigAtom = Atom.make((get): ServerConfig | null => {
  const environmentId = get(localEnvironmentIdAtom);
  return environmentId === null ? null : get(serverEnvironment.configValueAtom(environmentId));
}).pipe(Atom.withLabel("web-theme-server-config"));

/**
 * Null until the theme environment says what it publishes. Cached configs and
 * snapshots never carry themes, so a capable server has none until its theme
 * event lands.
 */
export const themeServerEnvironmentThemesAtom = Atom.make(
  (get): ReadonlyArray<EnvironmentTheme> | null => {
    const config = get(themeServerConfigAtom);
    if (config === null) return null;
    if (config.environmentThemes !== undefined) return config.environmentThemes;
    return config.environment.capabilities.environmentThemes === true
      ? null
      : EMPTY_ENVIRONMENT_THEMES;
  },
).pipe(Atom.withLabel("web-theme-server-environment-themes"));

export const themeServerSettingsAtom = Atom.make(
  (get): ServerSettings => get(themeServerConfigAtom)?.settings ?? DEFAULT_SERVER_SETTINGS,
).pipe(Atom.withLabel("web-theme-server-settings"));

function sameHarnessMaps<T>(
  left: ReadonlyMap<EnvironmentId, T>,
  right: ReadonlyMap<EnvironmentId, T>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [environmentId, harnesses] of left) {
    if (right.get(environmentId) !== harnesses) return false;
  }
  return true;
}

export const environmentHarnessesIgnoringCheckedAtAtom = Atom.family(
  (environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<ServerHarness> | null => {
      const harnesses = get(serverEnvironment.harnessesValueAtom(environmentId));
      if (harnesses === null) return null;
      return reuseHarnessesIgnoringCheckedAt(
        Option.getOrNull(get.self<ReadonlyArray<ServerHarness> | null>()),
        harnesses,
      );
    }).pipe(Atom.withLabel(`web-environment-harnesses-ignoring-checked-at:${environmentId}`)),
);

export const harnessesIgnoringCheckedAtAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get): ReadonlyArray<ServerHarness> =>
      get(environmentHarnessesIgnoringCheckedAtAtom(environmentId)) ?? EMPTY_SERVER_HARNESSES,
  ).pipe(Atom.withLabel(`web-harnesses-ignoring-checked-at:${environmentId}`)),
);

export const primaryServerHarnessesIgnoringCheckedAtAtom = Atom.make(
  (get): ReadonlyArray<ServerHarness> => {
    const environmentId = get(primaryEnvironmentIdAtom);
    return environmentId === null
      ? EMPTY_SERVER_HARNESSES
      : get(harnessesIgnoringCheckedAtAtom(environmentId));
  },
).pipe(Atom.withLabel("web-primary-server-harnesses-ignoring-checked-at"));

const environmentHarnessUpdateCandidatesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<HarnessUpdateCandidate> =>
    reuseHarnessUpdateCandidates(
      Option.getOrNull(get.self<ReadonlyArray<HarnessUpdateCandidate>>()),
      get(serverEnvironment.harnessesValueAtom(environmentId)) ?? EMPTY_SERVER_HARNESSES,
    ),
  ).pipe(Atom.withLabel(`web-harness-update-candidates:${environmentId}`)),
);

export const harnessUpdateCandidatesByEnvironmentAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, ReadonlyArray<HarnessUpdateCandidate>>();
  for (const environmentId of get(environmentCatalog.catalogValueAtom).entries.keys()) {
    next.set(environmentId, get(environmentHarnessUpdateCandidatesAtom(environmentId)));
  }
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<EnvironmentId, ReadonlyArray<HarnessUpdateCandidate>>>(),
  );
  return previous !== null && sameHarnessMaps(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-harness-update-candidates-by-environment"));

// A string per environment, so usage, model and progress pushes do not re-render its readers.
const environmentUncheckedProvidersAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): string =>
    uncheckedHarnessNames(
      get(serverEnvironment.harnessesValueAtom(environmentId)) ?? EMPTY_SERVER_HARNESSES,
    ),
  ).pipe(Atom.withLabel(`web-unchecked-harnesses:${environmentId}`)),
);

/** Harnesses X Code could update, by environment, whose latest version it could not look up. */
export const uncheckedProvidersByEnvironmentAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, string>();
  for (const environmentId of get(environmentCatalog.catalogValueAtom).entries.keys()) {
    const names = get(environmentUncheckedProvidersAtom(environmentId));
    if (names !== "") next.set(environmentId, names);
  }
  const previous = Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, string>>());
  return previous !== null && sameHarnessMaps(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-unchecked-harnesses-by-environment"));

export const harnessesByEnvironmentIgnoringCheckedAtAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, ReadonlyArray<ServerHarness>>();
  for (const environmentId of get(environmentCatalog.catalogValueAtom).entries.keys()) {
    const harnesses = get(environmentHarnessesIgnoringCheckedAtAtom(environmentId));
    if (harnesses !== null) {
      next.set(environmentId, harnesses);
    }
  }
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<EnvironmentId, ReadonlyArray<ServerHarness>>>(),
  );
  return previous !== null && sameHarnessMaps(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-harnesses-by-environment-ignoring-checked-at"));

export function latestHarnessCheckedAt(
  harnesses: ReadonlyArray<Pick<ServerHarness, "checkedAt">>,
): string | null {
  if (harnesses.length === 0) return null;
  return harnesses.reduce(
    (latest, harness) => (harness.checkedAt > latest ? harness.checkedAt : latest),
    harnesses[0]!.checkedAt,
  );
}

export const harnessManualRefreshStampAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<{
    readonly refreshedAt: string;
    readonly serverCheckedAt: string | null;
  } | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`web-harness-manual-refresh-stamp:${environmentId}`),
  ),
);

export function createHarnessLastCheckedAtAtom(
  harnessesAtom: Atom.Atom<ReadonlyArray<Pick<ServerHarness, "checkedAt">> | null>,
  manualRefreshStampAtom: Atom.Atom<{
    readonly refreshedAt: string;
    readonly serverCheckedAt: string | null;
  } | null>,
) {
  return Atom.make((get): string | null => {
    const serverCheckedAt = latestHarnessCheckedAt(get(harnessesAtom) ?? EMPTY_SERVER_HARNESSES);
    if (serverCheckedAt === null) return null;
    const manualRefresh = get(manualRefreshStampAtom);
    return manualRefresh !== null &&
      manualRefresh.serverCheckedAt === serverCheckedAt &&
      manualRefresh.refreshedAt > serverCheckedAt
      ? manualRefresh.refreshedAt
      : serverCheckedAt;
  });
}

export const harnessLastCheckedAtAtom = Atom.family((environmentId: EnvironmentId) =>
  createHarnessLastCheckedAtAtom(
    serverEnvironment.harnessesValueAtom(environmentId),
    harnessManualRefreshStampAtom(environmentId),
  ).pipe(Atom.withLabel(`web-harness-last-checked-at:${environmentId}`)),
);
