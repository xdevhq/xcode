import type { AcpRegistrySearchAgent } from "@xcode/contracts";
import type { EnvironmentId } from "@xcode/contracts/baseSchemas";
import { isManagedSettingPath, type ManagedPolicySummary } from "@xcode/contracts";
import {
  defaultInstanceIdForDriver,
  HarnessDriverKind,
  type HarnessInstanceConfig,
  type HarnessInstanceEnvironmentVariable,
  HarnessInstanceId,
  type HarnessInstanceMutation,
} from "@xcode/contracts";
import { isHarnessAvailable, type ServerHarness } from "@xcode/contracts";
import type { ServerSettings } from "@xcode/contracts/settings";
import { containsSecretReference } from "@xcode/contracts";
import type { HarnessClientDefinition } from "@xcode/harness-core/client";
import { type M, mSource, msg, type Msg } from "gt-i18n";
import {
  acpAgentToPrepare,
  acpRegistryAgentConfig,
  isConfiguredAcpRegistryAgent,
} from "./acpAgents.ts";
import {
  type EnvironmentFormChoice,
  environmentFormChoice,
  environmentFormTargets,
  type FormEnvironment,
  toggleFormEnvironment,
} from "./environmentForm.ts";
import { type EnvironmentWriteOutcome, writeToEnvironments } from "./environmentMatrix.ts";
import type { ArgumentRow } from "./argumentRows.ts";
import { harnessClients } from "./harnessClients.ts";
import {
  applyHarnessDraft,
  EMPTY_HARNESS_DRAFT,
  hasHarnessDraft,
  harnessDraftProblems,
  type HarnessInstanceDraft,
  type HarnessTextId,
  withHarnessDraftArguments,
  withHarnessDraftText,
} from "./harnessInstanceDraft.ts";
import { deriveAvailableInstanceId, deriveInstanceId } from "./harnessInstanceIds.ts";
import {
  canManageHarnessAccount,
  describeHarnessInstance,
  managedInstanceLocks,
  managedHarnessEnableDenial,
  readHarnessConfigText,
  type HarnessInstanceDescription,
} from "./harnessInstanceSettings.ts";
import {
  harnessSecretDraft,
  type HarnessSecretSetting,
  harnessSecretSettings,
  type HarnessVariableForm,
  harnessVariableForm,
  settleHarnessSecret,
  settleHarnessVariable,
} from "./harnessSecretForms.ts";
import { deriveHarnessSettingsFields } from "./harnessSettingsForm.ts";
import { getHarnessSummary } from "./harnessStatus.ts";
import type { HarnessesEnvironment } from "./harnessesMatrix.ts";
import {
  isBlankSecretDraft,
  type SecretSettingDraft,
  settingSecretSources,
} from "./secretRequest.ts";
import type { AtomCommandResult } from "./state/runtime.ts";
import {
  isHarnessCheckPending,
  normalizeHarnessAccentColor,
  resolveHarnessInstanceDisplayName,
} from "./state/harnessInstanceDisplay.ts";

const ACP_REGISTRY_DRIVER = "acpRegistry";
const CODEX_DRIVER = HarnessDriverKind.make("codex");

/** What Add harness lists on mobile. */
export interface NewHarnessOption extends Pick<
  HarnessClientDefinition,
  "driverKind" | "badgeLabel"
> {
  readonly key: string;
  readonly label: string | Msg;
  /** An agent is searched for before the details. */
  readonly searches?: true;
  readonly note?: Msg | string;
}

const CHATGPT_KEY = "chatgpt";

/** Codex on a ChatGPT account, with a runtime X Code installs and signs in itself. */
const CHATGPT_OPTION: NewHarnessOption = {
  key: CHATGPT_KEY,
  driverKind: CODEX_DRIVER,
  label: "ChatGPT",
  note: msg("Codex with your ChatGPT subscription"),
};

/** The harnesses Add harness offers by name; ACP Registry agents are found by searching. */
export const NEW_HARNESS_DEFINITIONS: ReadonlyArray<HarnessClientDefinition> =
  harnessClients.definitions.filter(({ driverKind }) => driverKind !== ACP_REGISTRY_DRIVER);

const ACP_AGENT_KEY = "acp";
const ACP_MANUAL_KEY = "acp-manual";

const ACP_OPTIONS: ReadonlyArray<NewHarnessOption> = [
  {
    key: ACP_AGENT_KEY,
    driverKind: HarnessDriverKind.make(ACP_REGISTRY_DRIVER),
    label: msg("ACP Registry"),
    searches: true,
    note: msg("Search agents that speak the Agent Client Protocol"),
  },
  {
    key: ACP_MANUAL_KEY,
    driverKind: HarnessDriverKind.make(ACP_REGISTRY_DRIVER),
    label: msg("Enter manually"),
    note: msg("A registry ID, or a command on the environment"),
  },
];

/** What the user chose for a harness that isn't added yet. */
export interface NewHarnessDraft {
  /** The registry agent that was picked, for the ACP Registry option. */
  readonly agent?: AcpRegistrySearchAgent;
  /** The ID of a new ChatGPT account, which has a name and no other details. */
  readonly chatGptId?: HarnessInstanceId;
  readonly driver: HarnessDriverKind;
  readonly label: string;
  readonly accentColor: string;
  /** Null while the ID follows the label. */
  readonly instanceIdOverride: string | null;
  readonly config: Record<string, unknown> | undefined;
  /** Only a local ACP command takes some before it is added. */
  readonly environment?: ReadonlyArray<HarnessInstanceEnvironmentVariable> | undefined;
}

const newHarnessDraft = (
  option: NewHarnessOption,
  uuid: () => string,
  resolve: M,
): NewHarnessDraft => ({
  ...(option.key === CHATGPT_KEY ? { chatGptId: newChatGptAccountId(uuid()) } : {}),
  driver: option.driverKind,
  label:
    option.key === CHATGPT_KEY
      ? resolve(msg({ context: "default name for a ChatGPT account" })`Personal`)
      : option.driverKind === ACP_REGISTRY_DRIVER
        ? ""
        : resolve(option.label),
  accentColor: "",
  instanceIdOverride: null,
  config: undefined,
});

/**
 * The IDs a new instance can't take. Codex and Claude run before anyone configures them, so theirs
 * are taken even when the settings don't name them.
 */
export const takenHarnessInstanceIds = (
  ...settings: ReadonlyArray<Pick<ServerSettings, "harnessInstances">>
): ReadonlySet<string> =>
  new Set([
    "codex",
    "claudeAgent",
    ...settings.flatMap(({ harnessInstances }) => Object.keys(harnessInstances ?? {})),
  ]);

/** The ID the user typed, or one that follows the label and isn't taken. */
export function newHarnessInstanceId(
  {
    driver,
    label,
    instanceIdOverride,
  }: Pick<NewHarnessDraft, "driver" | "label" | "instanceIdOverride">,
  taken: ReadonlySet<string>,
): string {
  if (instanceIdOverride !== null) return instanceIdOverride;
  const fallback = driver === ACP_REGISTRY_DRIVER ? `${driver}_custom` : driver;
  const harness = harnessClients.get(driver)?.label;
  return deriveAvailableInstanceId(
    (candidate) =>
      candidate === harness ? fallback : deriveInstanceId(driver, candidate) || fallback,
    label,
    taken,
  );
}

/** A free name to start from: the harness's own, or "Claude 2" when that account is taken. */
export function defaultNewHarnessName(
  driver: HarnessDriverKind,
  taken: ReadonlySet<string>,
): string {
  const label = harnessName(driver);
  const id = newHarnessInstanceId({ driver, label, instanceIdOverride: null }, taken);
  return `${label}${id.slice(driver.length).replace("_", " ")}`;
}

const INSTANCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

export function newHarnessInstanceIdProblem(
  id: string,
  taken: ReadonlySet<string>,
  resolve: M = mSource,
): string | null {
  if (id.length === 0) return resolve(msg("Enter an ID."));
  if (id.length > 64) return resolve(msg("Use 64 characters or fewer for the ID."));
  if (!INSTANCE_ID_PATTERN.test(id)) {
    return resolve(msg("Start the ID with a letter, then use only letters, digits, '-', or '_'."));
  }
  return taken.has(id)
    ? resolve(msg`Another harness already uses the ID ${{ id }}. Choose a different one.`)
    : null;
}

const CHATGPT_NAME_PREFIX = "ChatGPT - ";

export const newChatGptAccountId = (uuid: string) => HarnessInstanceId.make(`codex_${uuid}`);

export const newChatGptAccount = (name: string): HarnessInstanceConfig => ({
  driver: CODEX_DRIVER,
  displayName: `${CHATGPT_NAME_PREFIX}${name.trim()}`,
  enabled: true,
  config: { enabled: true, setupMode: "managed" },
});

/** The instance a draft adds. Codex added by name uses its own CLI, not ChatGPT's runtime. */
export function newHarnessInstance(draft: NewHarnessDraft): HarnessInstanceConfig {
  if (draft.chatGptId !== undefined) return newChatGptAccount(draft.label);
  const { driver, environment = [] } = draft;
  const label = draft.label.trim();
  const accentColor = normalizeHarnessAccentColor(draft.accentColor);
  const config = driver === "codex" ? { ...draft.config, setupMode: "existing" } : draft.config;
  return {
    driver,
    enabled: true,
    ...(label.length > 0 ? { displayName: label } : {}),
    ...(accentColor ? { accentColor } : {}),
    ...(config !== undefined && Object.keys(config).length > 0 ? { config } : {}),
    ...(environment.length > 0 ? { environment } : {}),
  };
}

type ReadyEnvironment = HarnessesEnvironment & {
  readonly config: NonNullable<HarnessesEnvironment["config"]>;
};

const isReady = (environment: HarnessesEnvironment): environment is ReadyEnvironment =>
  environment.config !== null;

/** The connected environments where this session can add a harness, whichever it is. */
export const newHarnessEnvironments = (
  environments: ReadonlyArray<HarnessesEnvironment>,
  projectSelected: boolean,
): ReadonlyArray<HarnessesEnvironment> =>
  // It is an environment setting, so never for a project.
  projectSelected
    ? []
    : environments.filter((environment) => isReady(environment) && environment.canManage);

/** The harnesses at least one of the environments allows, web's featured ones apart. */
export function newHarnessOptions(environments: ReadonlyArray<HarnessesEnvironment>) {
  const allowed = (option: NewHarnessOption) =>
    environments.some(
      ({ config }) => config !== null && newHarnessDenial(config.managedPolicy, option) === null,
    );
  const options = (featured: boolean) =>
    NEW_HARNESS_DEFINITIONS.filter((definition) => (definition.featured !== false) === featured)
      .flatMap(({ driverKind, label, badgeLabel }): NewHarnessOption[] => [
        { key: driverKind, driverKind, label, ...(badgeLabel === undefined ? {} : { badgeLabel }) },
        ...(driverKind === CODEX_DRIVER ? [CHATGPT_OPTION] : []),
      ])
      .filter(allowed);
  return {
    featured: options(true),
    more: options(false),
    agents: ACP_OPTIONS.filter(allowed),
  };
}

/** Why the policy rules a harness out. Owning Codex's launch settings rules out ChatGPT's. */
function newHarnessDenial(
  policy: ManagedPolicySummary | undefined,
  { key, driverKind }: Pick<NewHarnessOption, "key" | "driverKind">,
): Msg | string | null {
  const denial = managedHarnessEnableDenial(policy, driverKind) ?? managedInstanceDenial(policy);
  if (denial !== null) return denial;
  return policy !== undefined &&
    key === CHATGPT_KEY &&
    managedInstanceLocks(policy, driverKind)?.configKeys.has("setupMode")
    ? msg`Managed by ${{ organization: policy.organization }}.`
    : null;
}

/** Set when the policy owns the instance, or every instance when no ID is given. */
const managedInstanceDenial = (policy: ManagedPolicySummary | undefined, instanceId = "") =>
  policy !== undefined && isManagedSettingPath(policy, `harnessInstances.${instanceId}`)
    ? msg`Managed by ${{ organization: policy.organization }}.`
    : null;

/** Why a harness can't be added on a connected environment, or null when it can. */
function newHarnessLock(
  environment: HarnessesEnvironment,
  option: Pick<NewHarnessOption, "key" | "driverKind">,
) {
  if (!environment.canManage) {
    return msg("This session can view harnesses but can't change their settings.");
  }
  return newHarnessDenial(environment.config?.managedPolicy, option);
}

/**
 * Whether the harness's own program is on an environment, as far as an instance there that uses
 * the usual one has checked. Null when nothing has: one that is off reports "not installed" unasked.
 */
function harnessProgramFound(
  { harnesses, config }: Pick<HarnessesEnvironment, "harnesses" | "config">,
  driver: HarnessDriverKind,
): "found" | "installable" | "missing" | null {
  const checked = harnesses.filter(
    (harness: ServerHarness) =>
      harness.driver === driver &&
      harness.enabled &&
      harness.status !== "disabled" &&
      isHarnessAvailable(harness) &&
      !isHarnessCheckPending(harness) &&
      !hasOwnProgram(config?.settings.harnessInstances[harness.instanceId]?.config),
  );
  if (checked.length === 0) return null;
  if (checked.some(({ installed }) => installed)) return "found";
  return checked.some(({ setup }) => setup?.canInstall === true) ? "installable" : "missing";
}

const hasOwnProgram = (config: unknown): boolean =>
  typeof config === "object" &&
  config !== null &&
  "binaryPath" in config &&
  typeof config.binaryPath === "string" &&
  config.binaryPath.trim().length > 0;

/** An instance as it was sent, to tell later whether it arrived. */
export interface SentHarness {
  readonly instanceId: HarnessInstanceId;
  readonly instance: HarnessInstanceConfig;
}

export type NewHarnessChoice = EnvironmentFormChoice<HarnessesEnvironment, SentHarness>;

export const sameSentHarness = (left: SentHarness, right: SentHarness) =>
  left.instanceId === right.instanceId &&
  JSON.stringify(left.instance) === JSON.stringify(right.instance);

const configOf = ({ config }: HarnessInstanceConfig): Record<string, unknown> =>
  config !== null && typeof config === "object" ? (config as Record<string, unknown>) : {};

/** Whether an environment holds the instance as it was sent. It never sends a secret's value back. */
function holdsSentHarness(
  held: HarnessInstanceConfig | undefined,
  sent: HarnessInstanceConfig,
): boolean {
  if (
    held === undefined ||
    held.driver !== sent.driver ||
    held.enabled !== sent.enabled ||
    held.displayName !== sent.displayName ||
    held.accentColor !== sent.accentColor
  ) {
    return false;
  }
  const definition = harnessClients.get(sent.driver);
  const secretKeys = new Set(
    (definition === undefined ? [] : deriveHarnessSettingsFields(definition))
      .filter(({ secret }) => secret === true)
      .map(({ key }) => key),
  );
  const [heldConfig, sentConfig] = [configOf(held), configOf(sent)];
  const comparable = (variables: HarnessInstanceConfig["environment"] = []) =>
    JSON.stringify(
      variables.map(({ name, sensitive, value }) => [name, sensitive, sensitive ? null : value]),
    );
  return (
    [...new Set([...Object.keys(heldConfig), ...Object.keys(sentConfig)])].every(
      (key) =>
        secretKeys.has(key) || JSON.stringify(heldConfig[key]) === JSON.stringify(sentConfig[key]),
    ) && comparable(held.environment) === comparable(sent.environment)
  );
}

/**
 * The environments Add harness lists, and the ones its next save goes to. One whose reply was lost
 * counts as saved once it reports the instance as it was sent.
 */
function newHarnessTargets(
  environments: ReadonlyArray<HarnessesEnvironment>,
  option: Pick<NewHarnessOption, "key" | "driverKind">,
  agent: AcpRegistrySearchAgent | undefined,
  choice: NewHarnessChoice,
) {
  const { attempt } = choice;
  /** Under an ID other than the one this form gave it. */
  const hasAgent = ({ config }: HarnessesEnvironment) => {
    if (agent === undefined) return false;
    const others = Object.fromEntries(
      Object.entries(config?.settings.harnessInstances ?? {}).filter(
        ([id]) => id !== attempt?.draft.instanceId,
      ),
    );
    return isConfiguredAcpRegistryAgent(others, agent.id);
  };
  const targetsWith = (lock: (environment: HarnessesEnvironment) => Msg | string | null) =>
    environmentFormTargets({
      environments,
      // Where the agent already is, there is nothing to add, so the save doesn't wait for it.
      choice: {
        ...choice,
        picked: new Set(
          environments.flatMap((environment) =>
            choice.picked.has(environment.environmentId) && !hasAgent(environment)
              ? [environment.environmentId]
              : [],
          ),
        ),
      },
      landed: (attempt?.outcome.failed ?? []).flatMap(
        ({ environment: { environmentId }, refused }) => {
          // Nothing was sent there, so what it holds is another account, whose secret may differ.
          if (refused === true && !choice.doubted.has(environmentId)) return [];
          const now = environments.find((entry) => entry.environmentId === environmentId);
          const { instanceId, instance } = attempt!.draft;
          return holdsSentHarness(now?.config?.settings.harnessInstances[instanceId], instance)
            ? [environmentId]
            : [];
        },
      ),
      ready: isReady,
      lock,
      lists: () => true,
    });
  const lockOf = (environment: HarnessesEnvironment) =>
    hasAgent(environment) ? msg("Already added") : newHarnessLock(environment, option);
  let targets = targetsWith(lockOf);
  if (targets.fixed && attempt !== null && containsSecretReference(attempt.draft.instance)) {
    // The others would get the very same reference, which names a secret they don't have.
    const { saved, failed } = attempt.outcome;
    const owners = new Set([
      ...choice.saved,
      ...saved.map(({ environmentId }) => environmentId),
      ...failed.map(({ environment }) => environment.environmentId),
    ]);
    targets = targetsWith((environment) =>
      owners.has(environment.environmentId)
        ? lockOf(environment)
        : msg("The details use a secret of another environment. Add the harness here separately."),
    );
  }
  const { listed } = targets;
  return {
    ...targets,
    // The ones that can take it come first.
    listed: [
      ...listed.filter(({ blocked }) => blocked === null),
      ...listed.filter(({ blocked }) => blocked !== null),
    ],
    /** Something is chosen, but nothing can be sent there now. */
    stuck: targets.chosen.length === 0 && targets.waiting.length > 0,
  };
}

/** The form as it was sent, for once that can't change any more. */
const sentEntry = ({ instance }: SentHarness, chatGpt: boolean): NewHarnessEntry => ({
  draft: {
    driver: instance.driver,
    label: (instance.displayName ?? "").slice(chatGpt ? CHATGPT_NAME_PREFIX.length : 0),
    accentColor: instance.accentColor ?? "",
    instanceIdOverride: null,
    config: configOf(instance),
    environment: instance.environment,
  },
  // Its own revision, so inputs that keep their text are mounted again with what was sent.
  texts: { ...EMPTY_HARNESS_DRAFT, revision: -1 },
  named: true,
  variables: (instance.environment ?? []).map((variable, index) => ({
    id: -1 - index,
    form: harnessVariableForm(variable),
  })),
  secrets: {},
});

/** Adds the instance to each environment with a write of its own. */
export function addHarnessTo(
  environments: ReadonlyArray<HarnessesEnvironment>,
  { instanceId, instance }: SentHarness,
  /** The environment's settings now, not when the form last rendered. */
  currentInstances: (
    environmentId: EnvironmentId,
  ) => ServerSettings["harnessInstances"] | undefined,
  create: (
    environmentId: EnvironmentId,
    mutation: HarnessInstanceMutation,
  ) => Promise<AtomCommandResult<unknown, unknown>>,
  /** Downloads an ACP agent there, which has to work before the agent is added. */
  prepare: (
    environmentId: EnvironmentId,
    agentId: string,
  ) => Promise<AtomCommandResult<unknown, unknown>>,
): Promise<EnvironmentWriteOutcome<HarnessesEnvironment>> {
  return writeToEnvironments(environments, async ({ environmentId, config }) => {
    const denial = managedInstanceDenial(config?.managedPolicy, instanceId);
    if (denial !== null) return { refused: denial };
    if (currentInstances(environmentId)?.[instanceId] !== undefined) {
      return {
        refused: msg`Another harness already uses the ID ${{ id: instanceId }}. Choose a different one.`,
      };
    }
    const agentId = acpAgentToPrepare(instance);
    if (agentId !== null) {
      const prepared = await prepare(environmentId, agentId);
      if (prepared._tag === "Failure") return prepared;
    }
    return create(environmentId, { operation: "create", instanceId, instance });
  });
}

const harnessName = (driver: HarnessDriverKind) =>
  harnessClients.get(driver)?.label ?? String(driver);

/** Where the harness is known to be missing, and where nothing has looked yet. */
function missingHarnessPrograms(
  environments: ReadonlyArray<HarnessesEnvironment>,
  draft: Pick<NewHarnessDraft, "driver" | "config" | "chatGptId">,
) {
  if (
    draft.chatGptId !== undefined ||
    draft.driver === ACP_REGISTRY_DRIVER ||
    hasOwnProgram(draft.config)
  ) {
    return { missing: [], installable: false, unchecked: false };
  }
  const programs = environments.map((environment) => ({
    environment,
    state: harnessProgramFound(environment, draft.driver),
  }));
  const missing = programs.filter(({ state }) => state === "missing" || state === "installable");
  return {
    missing: missing.map(({ environment }) => environment),
    /** Whether signing in can install every one that is missing. */
    installable: missing.every(({ state }) => state === "installable"),
    unchecked: programs.some(({ state }) => state === null),
  };
}

/** Says a chosen environment lacks the harness's program before it is added there. */
function missingHarnessProgramsNote(
  environments: ReadonlyArray<HarnessesEnvironment>,
  draft: Pick<NewHarnessDraft, "driver" | "config" | "chatGptId">,
): string | Msg | null {
  const harness = harnessName(draft.driver);
  const { missing, installable, unchecked } = missingHarnessPrograms(environments, draft);
  if (missing.length > 0) {
    const labels = missing.map(({ label }) => label).join(", ");
    if (environments.length === 1) {
      return installable
        ? msg`${{ harness }} isn't installed. You can install it when you sign in.`
        : msg`${{ harness }} isn't installed. You can add it now, and it works once it is.`;
    }
    return installable
      ? msg`${{ harness }} isn't installed on ${{ environments: labels }}. You can install it there when you sign in.`
      : msg`${{ harness }} isn't installed on ${{ environments: labels }}. You can add it now, and it works there once it is.`;
  }
  return unchecked ? msg`X Code checks whether ${{ harness }} is installed once you add it.` : null;
}

/**
 * Describes a draft as if it were added, for the forms of an instance's own page. A field pinned on
 * any of the environments is locked: they all get the same instance.
 */
function describeNewHarness(
  environments: ReadonlyArray<HarnessesEnvironment>,
  draft: NewHarnessDraft,
  resolve: M = mSource,
) {
  const descriptions = environments.filter(isReady).map(({ config, harnesses }) =>
    describeHarnessInstance(
      {
        config,
        harnesses,
        projectIds: null,
        row: {
          instanceId: HarnessInstanceId.make("new"),
          explicitInstance: newHarnessInstance(draft),
          driver: draft.driver,
          isDefault: false,
        },
      },
      resolve,
    ),
  );
  const [first] = descriptions;
  if (first === undefined) return undefined;
  const locks = descriptions.flatMap((description) => description.locks ?? []);
  return locks.length === 0
    ? first
    : {
        ...first,
        locks: {
          ...locks[0]!,
          configKeys: new Set(locks.flatMap(({ configKeys }) => [...configKeys])),
        },
      };
}

export const MULTIPLE_ACCOUNTS_FAQ_URL =
  "https://github.com/xdevhq/xcode/blob/main/docs/user/faq.md#can-i-add-a-bunch-of-accounts-for-one-harness";

/** Whether an environment already has a signed-in account of a harness that discourages several. */
export const hasSignedInAccount = (
  environments: ReadonlyArray<Pick<HarnessesEnvironment, "harnesses">>,
  driver: HarnessDriverKind,
): boolean =>
  (driver === "codex" || driver === "claudeAgent") &&
  environments.some(({ harnesses }) =>
    harnesses.some(
      (harness) => harness.driver === driver && harness.auth.status === "authenticated",
    ),
  );

/** The Add harness form. Each harness keeps what was entered for it, so Back loses nothing. */
export interface NewHarnessForm {
  readonly option: NewHarnessOption | null;
  readonly drafts: Readonly<Record<string, NewHarnessEntry>>;
  readonly choice: NewHarnessChoice;
  /** Whether a save was tried, after which problems show. */
  readonly attempted: boolean;
}

export interface NewHarnessVariable {
  readonly id: number;
  readonly form: HarnessVariableForm;
}

const BLANK_SECRET: SecretSettingDraft = { sourceId: null, text: "" };
let addedVariables = 0;

export const newHarnessVariable = (): NewHarnessVariable => ({
  id: ++addedVariables,
  form: harnessVariableForm(null),
});

const isBlankVariable = ({ form }: NewHarnessVariable): boolean =>
  form.name.trim() === "" && isBlankSecretDraft(form.value);

interface NewHarnessEntry {
  readonly draft: NewHarnessDraft;
  /** The harness's own text settings as typed, valid or not. */
  readonly texts: HarnessInstanceDraft;
  /** Whether the user typed a name. Until then it follows what the environments have. */
  readonly named: boolean;
  /** A command's environment variables as typed. A blank one doesn't count. */
  readonly variables: ReadonlyArray<NewHarnessVariable>;
  /** Secrets as typed, by setting. */
  readonly secrets: Readonly<Record<string, SecretSettingDraft>>;
}

/** Starts on the only environment there is. With several the user picks: an account is a choice. */
export const newHarnessForm = (
  environments: ReadonlyArray<HarnessesEnvironment>,
): NewHarnessForm => ({
  option: null,
  drafts: {},
  choice: environmentFormChoice(
    environments.length === 1 ? environments.map(({ environmentId }) => environmentId) : [],
  ),
  attempted: false,
});

/** Picks a harness. One that was already saved somewhere doesn't carry over to the next. */
export function chooseNewHarness(
  form: NewHarnessForm,
  option: NewHarnessOption,
  uuid: () => string,
  resolve: M = mSource,
): NewHarnessForm {
  const { key } = option;
  // A save on its way belongs to the harness it was started for.
  if (form.option?.key === key || form.choice.saving.size > 0) return form;
  return {
    option,
    drafts: {
      ...form.drafts,
      [key]: form.drafts[key] ?? {
        draft: newHarnessDraft(option, uuid, resolve),
        texts: EMPTY_HARNESS_DRAFT,
        named: false,
        variables: [],
        secrets: {},
      },
    },
    choice: environmentFormChoice([...form.choice.picked]),
    attempted: false,
  };
}

/** Picks the registry agent to add. Another one starts over, also where the last one was saved. */
export function chooseAcpAgent(
  form: NewHarnessForm,
  agent: AcpRegistrySearchAgent,
): NewHarnessForm {
  const entry = form.option === null ? undefined : form.drafts[form.option.key];
  if (entry?.draft.agent?.id === agent.id || form.choice.saving.size > 0) return form;
  return updateEntry(
    { ...form, choice: environmentFormChoice([...form.choice.picked]), attempted: false },
    ({ draft }) => ({
      draft: {
        driver: draft.driver,
        agent,
        label: agent.name,
        accentColor: "",
        instanceIdOverride: null,
        config: acpRegistryAgentConfig(agent),
      },
      texts: EMPTY_HARNESS_DRAFT,
      named: false,
    }),
  );
}

const withoutReferences = (entry: NewHarnessEntry): NewHarnessEntry => ({
  ...entry,
  secrets: Object.fromEntries(
    Object.entries(entry.secrets).filter(([, { sourceId }]) => sourceId === null),
  ),
  variables: entry.variables.map((variable) =>
    variable.form.value.sourceId === null
      ? variable
      : { ...variable, form: { ...variable.form, value: BLANK_SECRET } },
  ),
});

/** Picks an environment or lets it go. A secret reference names one environment's own, so it goes. */
export const toggleNewHarnessEnvironment = (
  form: NewHarnessForm,
  environmentId: EnvironmentId,
): NewHarnessForm => ({
  ...form,
  drafts: Object.fromEntries(
    Object.entries(form.drafts).map(([key, entry]) => [key, withoutReferences(entry)]),
  ),
  choice: toggleFormEnvironment(form.choice, environmentId),
});

function updateEntry(
  form: NewHarnessForm,
  update: (entry: NewHarnessEntry) => Partial<NewHarnessEntry>,
): NewHarnessForm {
  const key = form.option?.key;
  const entry = key === undefined ? undefined : form.drafts[key];
  return key === undefined || entry === undefined
    ? form
    : { ...form, drafts: { ...form.drafts, [key]: { ...entry, ...update(entry) } } };
}

export const updateNewHarness = (
  form: NewHarnessForm,
  patch: Partial<Omit<NewHarnessDraft, "driver">>,
): NewHarnessForm =>
  updateEntry(form, ({ draft, named }) => ({
    draft: { ...draft, ...patch },
    named: named || patch.label !== undefined,
  }));

export const updateNewHarnessText = (
  form: NewHarnessForm,
  instance: HarnessInstanceConfig,
  id: HarnessTextId,
  text: string,
): NewHarnessForm =>
  updateEntry(form, ({ texts }) => ({ texts: withHarnessDraftText(texts, instance, id, text) }));

/** Takes the settings of an instance edited by the forms of an instance's own page. */
export const applyNewHarnessInstance = (
  form: NewHarnessForm,
  { config }: HarnessInstanceConfig,
): NewHarnessForm =>
  updateNewHarness(form, { config: config as Record<string, unknown> | undefined });

export const updateNewHarnessArguments = (
  form: NewHarnessForm,
  instance: HarnessInstanceConfig,
  rows: ReadonlyArray<ArgumentRow>,
): NewHarnessForm =>
  updateEntry(form, ({ texts }) => ({ texts: withHarnessDraftArguments(texts, instance, rows) }));

const ACP_AGENT_ID = /^[a-z0-9][a-z0-9._-]*$/;

/** What an agent entered by hand still lacks: its registry ID, or the command it runs. */
export function acpManualProblems({
  config,
}: Pick<HarnessInstanceConfig, "config">): ReadonlyArray<HarnessTextId> {
  if (readHarnessConfigText(config, "source") === "local") {
    return readHarnessConfigText(config, "commandPath") === null ? ["config.commandPath"] : [];
  }
  const agentId = readHarnessConfigText(config, "agentId");
  return agentId !== null && ACP_AGENT_ID.test(agentId) ? [] : ["config.agentId"];
}

/** Keeps a secret as typed, valid or not, so leaving its page loses nothing. */
export const updateNewHarnessSecret = (
  form: NewHarnessForm,
  id: string,
  secret: SecretSettingDraft,
): NewHarnessForm =>
  updateEntry(form, ({ secrets }) => ({ secrets: { ...secrets, [id]: secret } }));

/** Keeps a variable as typed, valid or not. Null removes it. */
export const updateNewHarnessVariable = (
  form: NewHarnessForm,
  id: number,
  next: HarnessVariableForm | null,
): NewHarnessForm =>
  updateEntry(form, ({ variables }) => {
    const others = variables.filter((variable) => variable.id !== id);
    if (next === null) return { variables: others };
    return {
      variables:
        others.length === variables.length
          ? [...variables, { id, form: next }]
          : variables.map((variable) => (variable.id === id ? { id, form: next } : variable)),
    };
  });

/** Where a secret can come from. A reference names one environment's own, so several take none. */
function newHarnessSources(
  picked: ReadonlyArray<HarnessesEnvironment>,
  setting: Pick<HarnessSecretSetting, "acceptsReference" | "saved">,
  resolve: M,
) {
  const config = picked.length === 1 ? picked[0]!.config : null;
  return setting.acceptsReference && config !== null
    ? settingSecretSources(config, setting.saved, resolve)
    : [];
}

/** Whether closing the form would lose something: a chosen environment or anything entered. */
export const hasNewHarnessInput = (
  form: NewHarnessForm,
  environments: ReadonlyArray<HarnessesEnvironment>,
): boolean =>
  (environments.length > 1 && form.choice.picked.size > 0) ||
  Object.values(form.drafts).some(
    ({ draft, texts, named, secrets, variables }) =>
      named ||
      draft.accentColor !== "" ||
      draft.instanceIdOverride !== null ||
      draft.config !== undefined ||
      hasHarnessDraft(texts) ||
      !variables.every(isBlankVariable) ||
      Object.values(secrets).some((secret) => !isBlankSecretDraft(secret)),
  );

/** What to ask before the sheet closes, or null when closing it loses nothing. */
export function newHarnessCloseQuestion(
  form: NewHarnessForm,
  view: NewHarnessView | null,
  environments: ReadonlyArray<HarnessesEnvironment>,
) {
  if (view?.targets.complete === true) return null;
  if (form.choice.saving.size > 0) {
    return {
      title: msg("Close while it's being added?"),
      message: msg("It's still added once that finishes."),
      stay: msg("Keep open"),
      leave: msg("Close"),
    };
  }
  return hasNewHarnessInput(form, environments)
    ? {
        title: msg("Discard changes?"),
        message: msg("Your unsaved changes will be lost."),
        stay: msg("Keep editing"),
        leave: msg("Discard changes"),
      }
    : null;
}

/** What to say when a save fails after its sheet was closed, or null when all of it worked. */
export const newHarnessLateFailure = (
  outcome: EnvironmentWriteOutcome<HarnessesEnvironment>,
  title: string,
  resolve: M,
): { readonly title: string; readonly message: string } | null =>
  outcome.failed.length === 0
    ? null
    : {
        title: resolve(msg`Could not add ${{ harness: title }}`),
        message: outcome.failed
          .map(({ environment, reason }) => `${environment.label}: ${reason(resolve)}`)
          .join("\n"),
      };

export type NewHarnessProblem = "name" | "id" | "variables" | HarnessTextId;

/**
 * The harness's own name is ignored for another account, which then goes by its ID. So the form
 * asks for one that the lists show as it is.
 */
export function newHarnessNameProblem(
  { driver, label, chatGptId }: Pick<NewHarnessDraft, "driver" | "label" | "chatGptId">,
  instanceId: HarnessInstanceId,
  resolve: M,
): string | null {
  const name = label.trim();
  if (instanceId === defaultInstanceIdForDriver(driver)) return null;
  if (name === "") return resolve(msg("Enter a name."));
  // A ChatGPT account's name is added to "ChatGPT", so any will do.
  if (chatGptId !== undefined) return null;
  return resolveHarnessInstanceDisplayName({ instanceId, driver, displayName: name }) === name
    ? null
    : resolve(
        msg`X Code uses the name ${{ name }} for the harness itself. Choose another one for this account.`,
      );
}

/** Puts the typed secrets into the draft, and tells which ones can't be saved as they are. */
function applySecrets(
  draft: NewHarnessDraft,
  secrets: NewHarnessEntry["secrets"],
  describe: (draft: NewHarnessDraft) => HarnessInstanceDescription | undefined,
  picked: ReadonlyArray<HarnessesEnvironment>,
  resolve: M,
) {
  let { config, environment } = draft;
  const secretProblems: HarnessTextId[] = [];
  for (const [id, typed] of Object.entries(secrets)) {
    const description = describe({ ...draft, config, environment });
    const setting = description && harnessSecretSettings(description).find((s) => s.id === id);
    if (setting === undefined) continue;
    const settled = settleHarnessSecret(
      setting,
      typed,
      newHarnessSources(picked, setting, resolve),
      resolve,
    );
    if ("problem" in settled) secretProblems.push(id as HarnessTextId);
    else if (settled.next !== null) {
      config = settled.next.config as NewHarnessDraft["config"];
      environment = settled.next.environment;
    }
  }
  return { withSecrets: { ...draft, config, environment }, secretProblems };
}

/** Puts a command's typed variables into the draft, and tells what is wrong with the others. */
function applyVariables(
  draft: NewHarnessDraft,
  variables: ReadonlyArray<NewHarnessVariable>,
  describe: (draft: NewHarnessDraft) => HarnessInstanceDescription | undefined,
  picked: ReadonlyArray<HarnessesEnvironment>,
  resolve: M,
) {
  let { environment } = draft;
  const variableProblems = new Map<number, string>();
  for (const variable of variables) {
    const description = describe({ ...draft, environment });
    if (description?.hasCommandArguments !== true || isBlankVariable(variable)) continue;
    const { form } = variable;
    const sources = variableSources(picked, form, resolve);
    const settled = settleHarnessVariable(description, null, form, sources, resolve);
    if ("problem" in settled) variableProblems.set(variable.id, settled.problem);
    else environment = settled.next.environment;
  }
  return { edited: { ...draft, environment }, variableProblems };
}

const variableSources = (
  picked: ReadonlyArray<HarnessesEnvironment>,
  { sensitive }: HarnessVariableForm,
  resolve: M,
) => newHarnessSources(picked, { acceptsReference: sensitive, saved: undefined }, resolve);

/** One of the new command's variables, for its own page: as typed, and what is wrong with it. */
export function newHarnessVariablePage(
  { variables, variableProblems, picked, targets }: NewHarnessView,
  id: number,
  resolve: M = mSource,
) {
  const variable = variables.find((entry) => entry.id === id);
  return variable === undefined || targets.fixed
    ? null
    : {
        form: variable.form,
        sources: variableSources(picked, variable.form, resolve),
        problem: variableProblems.get(id),
      };
}

/** One of the new harness's secrets, for its own page: as typed, and what is wrong with it. */
export function newHarnessSecret(
  { secretForms, secrets, picked, targets }: NewHarnessView,
  id: string,
  resolve: M = mSource,
) {
  const setting =
    secretForms === undefined || targets.fixed
      ? undefined
      : harnessSecretSettings(secretForms).find((entry) => entry.id === id);
  if (setting === undefined) return null;
  const draft = secrets[id] ?? harnessSecretDraft(setting);
  const sources = newHarnessSources(picked, setting, resolve);
  const settled = settleHarnessSecret(setting, draft, sources, resolve);
  return { setting, draft, sources, problem: "problem" in settled ? settled.problem : undefined };
}

/** What the form's pages show, from the environments as they are now. */
export function newHarnessView(
  form: NewHarnessForm,
  environments: ReadonlyArray<HarnessesEnvironment>,
  resolve: M = mSource,
) {
  const { option } = form;
  const entry = option === null ? undefined : form.drafts[option.key];
  if (option === null || entry === undefined) return null;
  const { driver } = entry.draft;
  const chatGpt = entry.draft.chatGptId !== undefined;
  const targets = newHarnessTargets(environments, option, entry.draft.agent, form.choice);
  const { attempt } = form.choice;
  const picked = targets.listed.flatMap((item) => (item.picked ? [item.environment] : []));
  const ready = picked.filter(isReady);
  // Once an environment has it, or may, the others get the very same one.
  const sentBefore = targets.fixed && attempt !== null ? attempt.draft : null;
  const shown = sentBefore === null ? entry : sentEntry(sentBefore, chatGpt);
  const { texts, secrets, variables } = shown;
  const taken = takenHarnessInstanceIds(...ready.map(({ config }) => config.settings));
  // Only the harness's first account goes by the harness's own name.
  const needsName = !chatGpt && taken.has(defaultInstanceIdForDriver(driver));
  const draft: NewHarnessDraft = {
    ...shown.draft,
    label: shown.named || !needsName ? shown.draft.label : "",
  };
  const describe = (edited: NewHarnessDraft) =>
    // An environment that is away doesn't take the details with it.
    describeNewHarness(ready.length > 0 ? ready : environments.filter(isReady), edited, resolve);
  const secretForms = describe(draft);
  const { withSecrets, secretProblems } = applySecrets(draft, secrets, describe, picked, resolve);
  const { edited: complete, variableProblems } = applyVariables(
    withSecrets,
    // What was sent is complete, and its secrets are not shown again.
    sentBefore === null ? variables : [],
    describe,
    picked,
    resolve,
  );
  const description = describe(complete);
  const instanceId =
    sentBefore?.instanceId ?? draft.chatGptId ?? newHarnessInstanceId(draft, taken);
  const idProblem =
    sentBefore === null ? newHarnessInstanceIdProblem(instanceId, taken, resolve) : null;
  const nameProblem =
    sentBefore === null && idProblem === null
      ? newHarnessNameProblem(draft, HarnessInstanceId.make(instanceId), resolve)
      : null;
  const edited = description === undefined ? null : applyHarnessDraft(texts, description);
  const problems: ReadonlyArray<NewHarnessProblem> =
    sentBefore !== null || description === undefined
      ? []
      : [
          ...(nameProblem === null ? [] : (["name"] as const)),
          ...(idProblem === null ? [] : (["id"] as const)),
          ...harnessDraftProblems(texts, description),
          ...secretProblems,
          ...(option.key === ACP_MANUAL_KEY && edited !== null ? acpManualProblems(edited) : []),
          ...(variableProblems.size > 0 ? (["variables"] as const) : []),
        ];
  const sent: SentHarness | null =
    sentBefore ??
    (edited === null || problems.length > 0
      ? null
      : {
          instanceId: HarnessInstanceId.make(instanceId),
          instance: edited,
        });
  return {
    option,
    /** Such as "Codex", which a ChatGPT account runs on. */
    harness: harnessName(draft.driver),
    /** Takes a name and nothing else. */
    chatGpt,
    agent: entry.draft.agent,
    /** The chosen environments, also where the picked agent already is. */
    searched: environments.filter(({ environmentId }) => form.choice.picked.has(environmentId)),
    title: entry.draft.agent?.name ?? resolve(option.label),
    /** The harness's own settings, which a searched agent and a ChatGPT account come with. */
    hasOwnSettings: !chatGpt && option.key !== ACP_AGENT_KEY,
    /** A command takes its variables with it. Any other harness gets them on its own page. */
    takesVariables: description?.hasCommandArguments === true,
    /** Adding it downloads the agent first, which can take minutes. */
    downloads: edited !== null && acpAgentToPrepare(edited) !== null,
    draft,
    /** Whether the harness has an account there, so that a name of its own is needed. */
    needsName,
    nameProblem,
    texts,
    secrets,
    variables,
    variableProblems,
    /** The ones worth listing. */
    listedVariables: variables.filter((variable) => !isBlankVariable(variable)),
    /** The settings before any secret was typed, which the secrets' own pages start from. */
    secretForms,
    targets,
    /** Whether the user picks environments at all. */
    several: environments.length > 1,
    picked,
    description,
    instanceId,
    idProblem,
    problems,
    sent,
    programNote: targets.fixed ? null : missingHarnessProgramsNote(ready, draft),
    /** The environments that have it now. */
    added: environments.filter(({ environmentId }) => targets.reached.has(environmentId)),
  };
}

/** Whether an account that was just added can still be signed in to, now or later. */
export const newHarnessAwaitsSignIn = (
  added: ReadonlyArray<Pick<HarnessesEnvironment, "harnesses">>,
  sent: SentHarness,
): boolean =>
  added.some((environment) => {
    const { account } = newHarnessSignIn(environment, sent);
    return account !== null && account.auth.status !== "authenticated";
  });

export type NewHarnessView = NonNullable<ReturnType<typeof newHarnessView>>;

/** An environment's row while choosing: why it can't be picked, or that the program is missing. */
export function newHarnessEnvironmentNote(
  { harness, draft }: Pick<NewHarnessView, "harness" | "draft">,
  { environment, saved, blocked }: FormEnvironment<HarnessesEnvironment>,
): string | Msg | null {
  if (saved) return msg({ context: "an environment a form was saved on" })`Saved`;
  if (blocked !== null) return blocked;
  return missingHarnessPrograms([environment], draft).missing.length > 0
    ? msg`${{ harness }} isn't installed`
    : null;
}

/**
 * What the sign-in step shows for an environment the harness was just added to: its account, if
 * X Code can sign it in, and how it is doing, if it can't or an agent failed its checks.
 */
export function newHarnessSignIn(
  { harnesses }: Pick<HarnessesEnvironment, "harnesses">,
  { instanceId }: SentHarness,
  resolve: M = mSource,
): {
  readonly account: ServerHarness | null;
  readonly status: {
    readonly tone: "muted" | "warning";
    readonly title: string;
    readonly detail: string | null;
  } | null;
} {
  const harness = harnesses.find((entry) => entry.instanceId === instanceId);
  // An agent that can't run looks like one without a sign-in unless its failure is shown.
  const failed =
    harness?.driver === ACP_REGISTRY_DRIVER &&
    harness.installed &&
    (harness.status === "warning" || harness.status === "error");
  const account =
    harness !== undefined &&
    canManageHarnessAccount(harness) &&
    (!failed || harness.setup?.canAuthenticate === true)
      ? harness
      : null;
  if (account !== null && !failed) return { account, status: null };
  const { headline, detail } = getHarnessSummary(harness, resolve);
  return { account, status: { tone: failed ? "warning" : "muted", title: headline, detail } };
}
