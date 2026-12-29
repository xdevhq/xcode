import {
  AuthHarnessesManageScope,
  sessionGrantsScope,
  type SessionGrantInput,
} from "@xcode/contracts";
import type { EnvironmentId, ProjectId } from "@xcode/contracts/baseSchemas";
import {
  isManagedDriverAllowed,
  isManagedSettingPath,
  type ManagedPolicySummary,
} from "@xcode/contracts";
import {
  defaultInstanceIdForDriver,
  HarnessDriverKind,
  HarnessInstanceId,
  type HarnessInstanceConfig,
  type HarnessInstanceEnvironmentVariable,
  type HarnessInstanceMutation,
} from "@xcode/contracts";
import type { ModelSelection } from "@xcode/contracts";
import type { ServerConfig, ServerHarness } from "@xcode/contracts";
import {
  DEFAULT_SERVER_SETTINGS,
  disallowedHarnessMessage,
  requiredScopesForServerSettingsPatch,
  resolveProjectHarnessInstanceEnabled,
  resolveHarnessInstanceEnabled,
  type ProjectSettingsOverrides,
  type ServerSettings,
  type ServerSettingsPatch,
  textGeneratorForSelection,
} from "@xcode/contracts/settings";
import { mSource, msg, type M } from "gt-i18n";
import {
  connectionErrorText,
  connectionStatusTitle,
  type EnvironmentConnectionPhase,
  type EnvironmentConnectionPresentation,
} from "./connection/index.ts";
import { thrownErrorMessage } from "./errors/index.ts";
import { harnessClients } from "./harnessClients.ts";
import { harnessEnvironmentWithoutNames } from "./harnessEnvironmentVariables.ts";
import { deriveHarnessSettingsFields, packageFieldText } from "./harnessSettingsForm.ts";
import { getHarnessInstanceSummary, installedHarnessVersion } from "./harnessStatus.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./state/runtime.ts";
import { normalizeHarnessAccentColor } from "./state/harnessInstanceDisplay.ts";
import type { HarnessSignInKey } from "@xcode/harness-core/client";

export function isHarnessSettingsEnvironmentAvailable(input: {
  readonly connectionPhase: EnvironmentConnectionPhase;
  readonly hasServerConfig: boolean;
}): boolean {
  return input.connectionPhase === "connected" && input.hasServerConfig;
}

export type HarnessEnvironmentAccess =
  | { readonly kind: "editable" }
  | { readonly kind: "loading"; readonly reason: "config" | "permissions" }
  | { readonly kind: "read-only" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "error" };

export type HarnessOperateAccess = "granted" | "denied" | "pending";

export function resolveRemoteOperateAccess(input: {
  readonly session: SessionGrantInput | null;
  readonly isPending: boolean;
  readonly hasError: boolean;
}): HarnessOperateAccess {
  if (input.hasError) return "denied";
  if (input.session === null) return input.isPending ? "pending" : "denied";
  return sessionGrantsScope(input.session, AuthHarnessesManageScope) ? "granted" : "denied";
}

/** Older servers save an instance without the fields their schema lacks (e.g. `usageAccess`). */
function harnessInstanceFieldsDropped(
  sent: HarnessInstanceConfig,
  saved: HarnessInstanceConfig | undefined,
): boolean {
  if (saved === undefined) return false;
  return Object.entries(sent).some(
    ([key, value]) =>
      key !== "config" &&
      value !== undefined &&
      saved[key as keyof HarnessInstanceConfig] === undefined,
  );
}

/** Sends harnessInstances even when empty; omission preserves the stored map for older clients. */
export function buildHarnessInstanceOverridePatch(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectIds: readonly ProjectId[],
  instanceId: HarnessInstanceId,
  value: boolean | undefined,
): Record<ProjectId, ProjectSettingsOverrides | null> {
  const patch: Record<ProjectId, ProjectSettingsOverrides | null> = {};
  for (const projectId of projectIds) {
    const current = settings.projectSettingsOverrides[projectId];
    const instances = { ...current?.harnessInstances };
    const instance = { ...instances[instanceId] };
    if (value === undefined) delete instance.enabled;
    else instance.enabled = value;
    if (Object.keys(instance).length > 0) instances[instanceId] = instance;
    else delete instances[instanceId];

    const { harnessInstances: _omit, ...rest } = current ?? {};
    const nextEntry: ProjectSettingsOverrides = { ...rest, harnessInstances: instances };
    patch[projectId] =
      Object.keys(rest).length === 0 && Object.keys(instances).length === 0 ? null : nextEntry;
  }
  return patch;
}

export function classifyHarnessEnvironmentAccess(input: {
  readonly connectionPhase: EnvironmentConnectionPhase;
  readonly hasServerConfig: boolean;
  readonly operateAccess: HarnessOperateAccess;
}): HarnessEnvironmentAccess {
  if (input.connectionPhase === "error") {
    return { kind: "error" };
  }
  if (input.connectionPhase !== "connected") {
    return { kind: "unavailable" };
  }
  if (!input.hasServerConfig) {
    return { kind: "loading", reason: "config" };
  }
  if (input.operateAccess === "pending") {
    return { kind: "loading", reason: "permissions" };
  }
  if (input.operateAccess === "denied") {
    return { kind: "read-only" };
  }
  return { kind: "editable" };
}

export function harnessEnvironmentUnavailableText(
  access: Exclude<HarnessEnvironmentAccess, { kind: "editable" | "read-only" }>,
  environment: { readonly label: string; readonly connection: EnvironmentConnectionPresentation },
  resolve: M = mSource,
): { readonly title: string; readonly description: string; readonly error: string | null } {
  if (access.kind === "loading") {
    return {
      title: resolve(msg("Loading harness settings")),
      description:
        access.reason === "permissions"
          ? resolve(msg("Checking what this session is allowed to change."))
          : resolve(msg`Waiting for ${{ environment: environment.label }}'s configuration.`),
      error: null,
    };
  }
  return {
    title:
      access.kind === "error"
        ? resolve(msg("Could not connect to this device"))
        : resolve(msg("Harness settings are unavailable")),
    description: connectionStatusTitle(environment.connection, resolve),
    error: connectionErrorText(environment.connection, resolve),
  };
}

export interface ManagedInstanceLocks {
  /** Keys inside the instance's `config` users cannot change. */
  readonly configKeys: ReadonlySet<string>;
  /** Environment variables users cannot edit, rename, or remove. */
  readonly environmentNames: ReadonlySet<string>;
  /** Under a runtime-mode ceiling every variable is the administrator's, not only named ones. */
  readonly wholeEnvironment: boolean;
  readonly reason: string;
}

/** What the policy pins on instances of `driver`, or undefined when nothing is. */
export function managedInstanceLocks(
  policy: ManagedPolicySummary | undefined,
  driver: HarnessDriverKind,
  resolve: M = mSource,
): ManagedInstanceLocks | undefined {
  const paths = policy?.limits?.harnesses?.lockedInstanceFields?.[driver];
  if (policy === undefined || paths === undefined || paths.length === 0) return undefined;
  const fieldsUnder = (prefix: string) =>
    new Set(paths.flatMap((path) => (path.startsWith(prefix) ? [path.slice(prefix.length)] : [])));
  return {
    configKeys: fieldsUnder("config."),
    environmentNames: fieldsUnder("environment."),
    wholeEnvironment: paths.includes("environment"),
    reason: resolve(msg`Managed by ${{ organization: policy.organization }}.`),
  };
}

/** Why the policy refuses turning `driver` on; turning it off stays the user's call. */
export function managedHarnessEnableDenial(
  policy: ManagedPolicySummary | undefined,
  driver: HarnessDriverKind,
): string | undefined {
  return isManagedDriverAllowed(policy, driver)
    ? undefined
    : disallowedHarnessMessage(
        policy?.organization,
        harnessClients.get(driver)?.label ?? String(driver),
      );
}

export interface HarnessInstanceEnablement {
  /** What the switch shows: whether every checkout has it on, or the device's value. */
  readonly enabled: boolean;
  /** The project's checkouts disagree. */
  readonly mixed: boolean;
  readonly deviceEnabled: boolean;
  readonly projectScoped: boolean;
  /** At least one checkout has its own choice, so there is one to reset. */
  readonly overridden: boolean;
  /** Why the selected project cannot have its own choice here. Never fall back to the device's. */
  readonly projectDenial: "no-checkout" | "unsupported" | undefined;
}

/**
 * The selected project's checkouts on an environment, or null without a selected project. A
 * selected project with none here, or no longer known, gives an empty list.
 */
export function selectedProjectIds(
  groups: ReadonlyArray<{
    readonly key: string;
    readonly members: ReadonlyArray<{
      readonly project: { readonly id: ProjectId; readonly environmentId: EnvironmentId };
    }>;
  }>,
  selectedProjectKey: string | null,
  environmentId: EnvironmentId,
): ReadonlyArray<ProjectId> | null {
  if (selectedProjectKey === null) return null;
  return (groups.find((group) => group.key === selectedProjectKey)?.members ?? [])
    .filter(({ project }) => project.environmentId === environmentId)
    .map(({ project }) => project.id);
}

/** Null `projectIds` is the device scope. */
export function resolveHarnessInstanceEnablement(
  settings: Pick<ServerSettings, "harnessInstances" | "projectSettingsOverrides">,
  row: HarnessInstanceRow,
  projectIds: ReadonlyArray<ProjectId> | null,
  supportsProjectOverrides: boolean,
): HarnessInstanceEnablement {
  const deviceEnabled = resolveHarnessInstanceEnabled(
    row.explicitInstance ?? { driver: row.driver },
  );
  const device = { enabled: deviceEnabled, mixed: false, deviceEnabled, overridden: false };
  if (projectIds === null) return { ...device, projectScoped: false, projectDenial: undefined };
  if (projectIds.length === 0 || !supportsProjectOverrides) {
    return {
      ...device,
      projectScoped: true,
      projectDenial: projectIds.length === 0 ? "no-checkout" : "unsupported",
    };
  }
  const values = projectIds.map((id) =>
    resolveProjectHarnessInstanceEnabled(settings, id, row.instanceId),
  );
  const enabled = values.every(Boolean);
  return {
    enabled,
    mixed: !enabled && values.some(Boolean),
    deviceEnabled,
    projectScoped: true,
    overridden: projectIds.some(
      (id) =>
        settings.projectSettingsOverrides[id]?.harnessInstances?.[row.instanceId]?.enabled !==
        undefined,
    ),
    projectDenial: undefined,
  };
}

/**
 * Whether the session may write this override. It is a plain setting, but the write resends each
 * project's whole entry, which takes more when that holds scripts or the project's own MCP servers.
 */
export function canWriteHarnessOverride(
  session: SessionGrantInput | null,
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectIds: ReadonlyArray<ProjectId>,
  instanceId: HarnessInstanceId,
): boolean {
  return (
    session !== null &&
    requiredScopesForServerSettingsPatch({
      projectSettingsOverrides: buildHarnessInstanceOverridePatch(
        settings,
        projectIds,
        instanceId,
        undefined,
      ),
    }).every((scope) => sessionGrantsScope(session, scope))
  );
}

/** Whether the app can sign this harness in or out. */
export const canManageHarnessAccount = (
  harness: Pick<ServerHarness, "driver" | "installed" | "setup">,
): boolean =>
  harness.setup?.canAuthenticate === true ||
  (harness.driver === ACP_REGISTRY_DRIVER && harness.installed);

const CURSOR_DRIVER = HarnessDriverKind.make("cursor");
const ACP_REGISTRY_DRIVER = HarnessDriverKind.make("acpRegistry");
const ALWAYS_LISTED_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent"]);

export interface HarnessInstanceRow {
  readonly instanceId: HarnessInstanceId;
  /** Undefined for a default slot the user never configured. */
  readonly explicitInstance: HarnessInstanceConfig | undefined;
  readonly driver: HarnessDriverKind;
  /** A default slot resets instead of being deleted. */
  readonly isDefault: boolean;
}

/** Every instance Settings → Harnesses lists for an environment; `targetInstanceId` always shows. */
export function deriveHarnessInstanceRows(
  settings: Pick<ServerSettings, "harnessInstances">,
  serverHarnesses: ReadonlyArray<Pick<ServerHarness, "instanceId">>,
  targetInstanceId?: HarnessInstanceId,
): ReadonlyArray<HarnessInstanceRow> {
  const byDriver = new Map<HarnessDriverKind, HarnessInstanceRow[]>();
  for (const [id, instance] of Object.entries(settings.harnessInstances ?? {})) {
    const list = byDriver.get(instance.driver) ?? [];
    list.push({
      instanceId: id as HarnessInstanceId,
      explicitInstance: instance,
      driver: instance.driver,
      isDefault: false,
    });
    byDriver.set(instance.driver, list);
  }

  const rows: HarnessInstanceRow[] = [];
  for (const definition of harnessClients.definitions) {
    const driver = definition.driverKind;
    const defaultInstanceId = defaultInstanceIdForDriver(driver);
    if (
      driver === CURSOR_DRIVER &&
      !serverHarnesses.some((harness) => harness.instanceId === defaultInstanceId)
    ) {
      continue;
    }
    const explicitInstance = settings.harnessInstances?.[defaultInstanceId];
    // An instance of another driver can own this id; it is listed under its own driver.
    const slotTakenByOtherDriver =
      explicitInstance !== undefined && explicitInstance.driver !== driver;
    const hasDefaultSlot =
      definition.hasDefaultInstance !== false || explicitInstance !== undefined;
    if (
      hasDefaultSlot &&
      !slotTakenByOtherDriver &&
      (ALWAYS_LISTED_DRIVERS.has(driver) ||
        explicitInstance !== undefined ||
        resolveHarnessInstanceEnabled({ driver }) ||
        defaultInstanceId === targetInstanceId)
    ) {
      rows.push({ instanceId: defaultInstanceId, explicitInstance, driver, isDefault: true });
    }
    rows.push(
      ...(byDriver.get(driver) ?? []).filter((row) => row.instanceId !== defaultInstanceId),
    );
    byDriver.delete(driver);
  }
  // Drivers this build does not know keep their rows, so a fork's instances stay reachable.
  return [...rows, ...[...byDriver.values()].flat()];
}

export function harnessInstanceName(instance: HarnessInstanceConfig): string {
  return (
    instance.displayName?.trim() ||
    harnessClients.get(instance.driver)?.label ||
    String(instance.driver)
  );
}

export function readHarnessConfigText(config: unknown, key: string): string | null {
  if (config === null || typeof config !== "object") return null;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function readCodexSetupMode(config: unknown): "managed" | "existing" {
  return readHarnessConfigText(config, "setupMode") === "managed" ? "managed" : "existing";
}

/** Older settings can also keep `enabled: false` inside `config`, which would still turn it off. */
export function withHarnessEnabled(
  instance: HarnessInstanceConfig,
  enabled: boolean,
): HarnessInstanceConfig {
  const { config } = instance;
  const configOff =
    typeof config === "object" &&
    config !== null &&
    "enabled" in config &&
    config.enabled === false;
  return {
    ...instance,
    enabled,
    ...(enabled && configOff ? { config: { ...config, enabled: true } } : {}),
  };
}

/** A leftover `grok` instance always resolves as off, so its switch cannot turn it on. */
export const isHarnessSwitchFixed = (driver: string): boolean => driver === "grok";

export function withHarnessDisplayName(
  instance: HarnessInstanceConfig,
  value: string,
): HarnessInstanceConfig {
  const { displayName: _omit, ...rest } = instance;
  const displayName = value.trim();
  return displayName.length > 0 ? { ...rest, displayName } : rest;
}

export function withHarnessAccentColor(
  instance: HarnessInstanceConfig,
  value: string,
): HarnessInstanceConfig {
  const { accentColor: _omit, ...rest } = instance;
  const accentColor = normalizeHarnessAccentColor(value);
  return accentColor ? { ...rest, accentColor } : rest;
}

export function withHarnessConfig(
  instance: HarnessInstanceConfig,
  config: Record<string, unknown> | undefined,
): HarnessInstanceConfig {
  const { config: _omit, ...rest } = instance;
  return config !== undefined ? { ...rest, config } : rest;
}

export function withHarnessEnvironment(
  instance: HarnessInstanceConfig,
  environment: ReadonlyArray<HarnessInstanceEnvironmentVariable>,
): HarnessInstanceConfig {
  const { environment: _omit, ...rest } = instance;
  const named = environment.filter((variable) => variable.name.trim().length > 0);
  return named.length > 0 ? { ...rest, environment: named } : rest;
}

/**
 * Replaces the variables that have no field of their own. One named like a field takes its place,
 * so a name is never saved twice: the last would win while the field shows the first.
 */
export function withGenericHarnessEnvironment(
  instance: HarnessInstanceConfig,
  fieldNames: ReadonlySet<string>,
  environment: ReadonlyArray<HarnessInstanceEnvironmentVariable>,
): HarnessInstanceConfig {
  const names = new Set(environment.map((variable) => variable.name));
  return withHarnessEnvironment(instance, [
    ...(instance.environment ?? []).filter(
      (variable) => fieldNames.has(variable.name) && !names.has(variable.name),
    ),
    ...environment,
  ]);
}

/** The enabled, available harness that writes text such as titles: the chosen one, else the first. */
export function resolveTextGenerationHarness(
  instanceId: HarnessInstanceId,
  harnesses: ReadonlyArray<ServerHarness>,
): ServerHarness | undefined {
  const usable = harnesses.filter(
    (harness) =>
      harness.supportsTextGeneration !== false &&
      harness.enabled &&
      harness.availability !== "unavailable",
  );
  return usable.find((harness) => harness.instanceId === instanceId) ?? usable[0];
}

/**
 * The model a "use a separate model" switch starts from: the first of `candidates`, which come in
 * order of preference, that every target has, else the first the shown target has.
 */
export function chooseSeparateModel<Target>(input: {
  readonly candidates: readonly [ModelSelection, ...ModelSelection[]];
  readonly shownTarget: Target;
  readonly targetsLacking: (selection: ModelSelection) => readonly Target[];
}): ModelSelection {
  const { candidates, shownTarget, targetsLacking } = input;
  const usable = candidates.filter((selection) => selection.model !== "");
  return (
    usable.find((selection) => targetsLacking(selection).length === 0) ??
    usable.find((selection) => !targetsLacking(selection).includes(shownTarget)) ??
    candidates[0]
  );
}

type HarnessInstanceUpsert = Extract<HarnessInstanceMutation, { readonly operation: "upsert" }>;

/** The write that saves `next`. Turning off the text generation harness also resets that choice. */
export function planHarnessInstanceUpdate(input: {
  readonly settings: Pick<ServerSettings, "textGenerators" | "textGenerationModelSelection">;
  readonly harnesses: ReadonlyArray<ServerHarness>;
  readonly instanceId: HarnessInstanceId;
  readonly previous: HarnessInstanceConfig;
  readonly next: HarnessInstanceConfig;
  readonly canWriteSettings: boolean;
}): {
  readonly patch: ServerSettingsPatch;
  readonly harnessInstanceMutation: HarnessInstanceUpsert;
} {
  const { settings, harnesses, instanceId, previous, next } = input;
  const selectedId = settings.textGenerationModelSelection.instanceId;
  const resetsTextGeneration =
    input.canWriteSettings &&
    next.enabled === false &&
    resolveHarnessInstanceEnabled(previous) &&
    textGeneratorForSelection(settings, selectedId) === undefined &&
    resolveTextGenerationHarness(selectedId, harnesses)?.instanceId === instanceId;
  return {
    patch: resetsTextGeneration
      ? { textGenerationModelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection }
      : {},
    harnessInstanceMutation: { operation: "upsert", instanceId, instance: next },
  };
}

export type HarnessInstanceSave =
  /** `instance` is the server's redacted copy, safe to keep until the config stream catches up. */
  | { readonly saved: true; readonly instance: HarnessInstanceConfig | undefined }
  /** `error` is null when the save was interrupted, which needs no message. */
  | { readonly saved: false; readonly error: string | null };

export function settleHarnessInstanceSave(
  result: AtomCommandResult<Pick<ServerSettings, "harnessInstances">, unknown>,
  sent: HarnessInstanceUpsert,
  resolve: M = mSource,
): HarnessInstanceSave {
  if (result._tag === "Failure") {
    return { saved: false, error: harnessInstanceFailureText(result, resolve) };
  }
  const instance = result.value.harnessInstances?.[sent.instanceId];
  return harnessInstanceFieldsDropped(sent.instance, instance)
    ? {
        saved: false,
        error: resolve(msg("This environment does not support this setting. Update X Code on it.")),
      }
    : { saved: true, instance };
}

export function harnessInstanceFailureText(
  result: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
  resolve: M = mSource,
): string | null {
  if (isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  return error instanceof Error
    ? (thrownErrorMessage(error, resolve) ?? error.message)
    : resolve(msg("The settings update failed."));
}

/** What confirming a delete, or a default instance's reset, asks. */
export function harnessInstanceRemovalPrompt(
  { explicitInstance, driver, isDefault }: HarnessInstanceRow,
  resolve: M = mSource,
): { readonly question: string; readonly consequence: string } {
  const instance = explicitInstance ?? { driver };
  const harness = harnessInstanceName(instance);
  const removed = msg("Its saved settings, including any custom command, will be removed.");
  if (!isDefault) {
    return {
      question: resolve(msg`Remove the ${{ harness }} harness?`),
      consequence: resolve(removed),
    };
  }
  const turnsOff =
    resolveHarnessInstanceEnabled(instance) && !resolveHarnessInstanceEnabled({ driver });
  return {
    question: resolve(msg`Reset the ${{ harness }} harness to its defaults?`),
    consequence: resolve(
      turnsOff
        ? msg(
            "Its saved settings, including any custom command, will be removed. It will also be turned off.",
          )
        : removed,
    ),
  };
}

/** The registry agent whose managed files a deleted instance may leave behind. */
export function removedInstanceManagedAgent(instance: HarnessInstanceConfig): string | null {
  if (
    instance.driver !== ACP_REGISTRY_DRIVER ||
    readHarnessConfigText(instance.config, "source") === "local"
  ) {
    return null;
  }
  return readHarnessConfigText(instance.config, "agentId");
}

/**
 * Why a harness's program didn't start, said next to the field that sets it. Null when that field
 * can't be the reason, where the environment's own message has to do.
 */
export function missingHarnessProgram(
  harness: ServerHarness | undefined,
  config: unknown,
  resolve: M = mSource,
) {
  if (harness === undefined || harness.installed || harness.driver === "antigravity") return null;
  if (harness.driver === "codex" && readCodexSetupMode(config) === "managed") return null;
  if (readHarnessConfigText(config, "serverUrl") !== null) return null;
  const definition = harnessClients.get(harness.driver);
  if (definition === undefined) return null;
  const usual = deriveHarnessSettingsFields(definition, config ?? {}, resolve).find(
    ({ key }) => key === "binaryPath",
  )?.placeholder;
  if (usual === undefined) return null;
  const configured = readHarnessConfigText(config, "binaryPath") ?? usual;
  const isUsual = configured === usual;
  const command = `\`${configured}\``;
  const usualCommand = `\`${usual}\``;
  return {
    title: resolve(msg`Can't start ${{ command }}`),
    detail: isUsual
      ? resolve(msg`Install ${{ harness: definition.label }}, or enter the full path to it.`)
      : resolve(msg`Change the command, or clear it to use ${{ command: usualCommand }}.`),
    installCommand: isUsual ? definition.installCommand : undefined,
  };
}

export const signInKeyText = (key: HarnessSignInKey, resolve: M): HarnessSignInKey => ({
  ...key,
  label: packageFieldText(key.label, resolve),
  action: packageFieldText(key.action, resolve),
  choice: packageFieldText(key.choice, resolve),
  placeholder: packageFieldText(key.placeholder, resolve),
  ...(key.description === undefined
    ? {}
    : { description: packageFieldText(key.description, resolve) }),
});

export function describeHarnessInstance(
  input: {
    readonly config: Pick<ServerConfig, "environment" | "managedPolicy" | "settings">;
    readonly harnesses: ReadonlyArray<ServerHarness>;
    readonly row: HarnessInstanceRow;
    /** From `selectedProjectIds`. */
    readonly projectIds: ReadonlyArray<ProjectId> | null;
  },
  resolve: M = mSource,
) {
  const { config, harnesses, row, projectIds } = input;
  const { managedPolicy, settings } = config;
  const { instanceId, driver } = row;
  const instance = row.explicitInstance ?? { driver };
  const definition = harnessClients.get(driver);
  const harness = harnesses.find((candidate) => candidate.instanceId === instanceId);
  const enablement = resolveHarnessInstanceEnablement(
    settings,
    row,
    projectIds,
    config.environment.capabilities.projectHarnessInstanceOverrides === true,
  );
  const key = definition?.signInKey;
  const environmentFieldNames = new Set(key === undefined ? [] : [key.name]);
  return {
    row,
    instance,
    name: harnessInstanceName(instance),
    /** Undefined for a driver this build does not know: its configuration is only preserved. */
    definition,
    harness,
    enablement,
    /** Explains the switch when the project's choice needs it. */
    enablementNote:
      enablement.projectDenial === "no-checkout"
        ? resolve(
            msg`The selected project has no checkout on ${{ environment: config.environment.label }}.`,
          )
        : enablement.projectDenial === "unsupported"
          ? resolve(msg("This environment does not support this setting. Update X Code on it."))
          : enablement.mixed
            ? resolve(msg("On in some of this project's checkouts, off in others."))
            : enablement.overridden
              ? resolve(msg("Overridden for this project"))
              : undefined,
    summary: getHarnessInstanceSummary(harness, enablement.enabled || enablement.mixed, resolve),
    versionLabel: installedHarnessVersion(harness),
    enableDenial: managedHarnessEnableDenial(managedPolicy, driver),
    locks: managedInstanceLocks(managedPolicy, driver, resolve),
    /** Set when the policy pins this very instance, so it can be neither deleted nor reset. */
    removalDenial:
      managedPolicy !== undefined &&
      isManagedSettingPath(managedPolicy, `harnessInstances.${instanceId}`)
        ? resolve(msg`Managed by ${{ organization: managedPolicy.organization }}.`)
        : undefined,
    /** A managed Codex runtime takes its path and home from X Code, so it has no fields. */
    configFields:
      definition === undefined ||
      (driver === "codex" && readCodexSetupMode(instance.config) === "managed")
        ? []
        : deriveHarnessSettingsFields(definition, instance.config ?? {}, resolve),
    hasCommandArguments:
      driver === ACP_REGISTRY_DRIVER &&
      readHarnessConfigText(instance.config, "source") === "local",
    /** Used in place of a sign-in. */
    signInKey: key && signInKeyText(key, resolve),
    /** Variables without a dedicated field above. */
    environment: harnessEnvironmentWithoutNames(instance.environment, environmentFieldNames),
    environmentFieldNames,
    withEnvironment: (environment: ReadonlyArray<HarnessInstanceEnvironmentVariable>) =>
      withGenericHarnessEnvironment(instance, environmentFieldNames, environment),
  };
}

export type HarnessInstanceDescription = ReturnType<typeof describeHarnessInstance>;
