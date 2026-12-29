import type { EnvironmentId } from "@xcode/contracts/baseSchemas";
import {
  type HarnessInstanceId,
  type ServerHarness,
  type ServerSettings,
  type SettingsSecretValue,
  type UsageLimitSourceConfig,
  UsageLimitSourceId,
} from "@xcode/contracts";
import { parseUrl } from "@xcode/shared/url";
import { reportsOwnUsageLimits } from "@xcode/shared/usageLimits";
import { type M, mSource, msg } from "gt-i18n";
import {
  type EnvironmentFormChoice,
  environmentFormChoice,
  environmentFormTargets,
  toggleFormEnvironment,
} from "./environmentForm.ts";
import {
  type EnvironmentWriteOutcome,
  type MatrixRow,
  type MatrixState,
  sortMatrixRows,
  writeToEnvironments,
  type RefusedWrite,
} from "./environmentMatrix.ts";
import { getHarnessClient } from "./harnessClients.ts";
import { isHarnessCheckPending } from "./state/harnessInstanceDisplay.ts";
import { type HarnessesEnvironment, harnessSettingLock } from "./harnessesMatrix.ts";
import {
  secretForUrl,
  isBlankSecretDraft,
  type SecretSettingDraft,
  secretSettingDraftValue,
  settingSecretSources,
  type SecretForUrl,
  secretForUrlOrSaved,
  secretSettingDraft,
} from "./secretRequest.ts";
import type { AtomCommandResult } from "./state/runtime.ts";
import { isMachineLocalUrlHost } from "@xcode/shared/hostClassification";
import type { SwitchTarget } from "./scopedSwitch.ts";

type UsageSources = ServerSettings["usageLimitSources"];
export type UsageSourceKind = UsageLimitSourceConfig["kind"];

type SourceAddress = Pick<UsageLimitSourceConfig, "kind" | "url" | "command" | "args">;

export const usageSourceKindLabel = (kind: UsageSourceKind, resolve: M = mSource): string =>
  kind === "http"
    ? resolve(msg("HTTP quota source"))
    : kind === "command"
      ? resolve(msg("Command source"))
      : resolve(msg("CLIProxyAPI hub"));

const commandName = (command: string): string => command.split(/[\\/]/).at(-1) || command;

/** One argument per line, so arguments may contain spaces without shell quoting. */
export const parseCommandArgs = (text: string): readonly string[] =>
  text.split(/\r?\n/).filter((line) => line.length > 0);

/** Where a source is read from: a URL, or the command line as typed. */
export const usageSourceTarget = (source: SourceAddress): string =>
  source.kind === "command"
    ? [source.command ?? "", ...(source.args ?? [])].join(" ")
    : (source.url ?? "");

/** The name given to a source, or the program or host it is read from. */
export const usageSourceName = (
  source: SourceAddress & Pick<UsageLimitSourceConfig, "label">,
): string =>
  source.label?.trim() ||
  (source.kind === "command"
    ? commandName(source.command ?? "")
    : parseUrl(source.url ?? "")?.host || (source.url ?? ""));

/** Tells addresses apart. A saved key belongs to one of these and goes to no other. */
const usageSourceKey = (source: SourceAddress): string =>
  source.kind === "command"
    ? `command:${JSON.stringify([source.command ?? "", ...(source.args ?? [])])}`
    : `${source.kind}:${source.url ?? ""}`;

export const sameUsageSourceAddress = (left: SourceAddress, right: SourceAddress): boolean =>
  usageSourceKey(left) === usageSourceKey(right);

/** The ID to save a source under: that of the same one, or one no other source uses. */
export function usageSourceId(source: SourceAddress, sources: UsageSources): UsageLimitSourceId {
  const saved = Object.entries(sources).find(([, held]) => sameUsageSourceAddress(held, source));
  if (saved) return UsageLimitSourceId.make(saved[0]);
  const url = source.url ?? "";
  const slug = (
    source.kind === "command" ? commandName(source.command ?? "") : (parseUrl(url)?.host ?? url)
  )
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  // Settings merge by ID, so adding a different source must not replace an existing entry.
  const base = `${source.kind}-${slug || "source"}`;
  let id = base;
  for (let suffix = 2; id in sources; suffix += 1) {
    id = `${base}-${suffix}`;
  }
  return UsageLimitSourceId.make(id);
}

/** Why a source can't be saved with this address, or null when it can. */
export function usageSourceUrlProblem(url: string, resolve: M = mSource): string | null {
  if (url === "") return resolve(msg("Enter the address."));
  const endpoint = parseUrl(url);
  return endpoint !== null &&
    /^https?:$/.test(endpoint.protocol) &&
    !endpoint.username &&
    !endpoint.password
    ? null
    : resolve(msg("Enter an http:// or https:// URL without a user name or password."));
}

/** Why a source can't be saved with this URL or program, or null when it can. */
export const usageSourceAddressProblem = (
  source: SourceAddress,
  resolve: M = mSource,
): string | null =>
  source.kind !== "command"
    ? usageSourceUrlProblem(source.url ?? "", resolve)
    : source.command
      ? null
      : resolve(msg("Enter the program."));

/**
 * The other source an environment reads from this address, which can't be saved twice. Two saved
 * earlier can still be edited: only moving one to a taken address counts.
 */
export const usageSourceWithAddress = (
  sources: UsageSources,
  address: SourceAddress,
  /** The one being edited. */
  except: UsageLimitSourceId | undefined,
): UsageLimitSourceConfig | undefined => {
  const edited = except === undefined ? undefined : readSource(sources, except);
  return edited !== undefined && sameUsageSourceAddress(edited, address)
    ? undefined
    : Object.entries(sources).find(
        ([id, source]) => id !== except && sameUsageSourceAddress(source, address),
      )?.[1];
};

export const usageSourceAddressTaken = (
  source: UsageLimitSourceConfig,
  resolve: M = mSource,
): string =>
  resolve(
    source.kind === "command"
      ? msg`${{ name: usageSourceName(source) }} already runs this program.`
      : msg`${{ name: usageSourceName(source) }} already uses this URL.`,
  );

const savedSecret = (saved: UsageLimitSourceConfig | null | undefined) =>
  saved ? { url: usageSourceKey(saved), secret: saved.managementKey } : null;

/** The key to send when a source is saved with this address. See `secretForUrl`. */
export const usageSourceSecret = (
  saved: UsageLimitSourceConfig | null | undefined,
  address: SourceAddress,
  entered: SettingsSecretValue,
): SecretForUrl => secretForUrl(savedSecret(saved), usageSourceKey(address), entered);

/** The same for a form that can edit a source on several environments at once. */
const usageSourceFormSecret = (
  editing: UsageSourceRow | null,
  saved: UsageLimitSourceConfig | null | undefined,
  address: SourceAddress,
  entered: SettingsSecretValue,
): SecretForUrl =>
  // One environment's reference shows in the form, so leaving the field empty takes it away.
  editing?.cells.length === 1
    ? usageSourceSecret(saved, address, entered)
    : secretForUrlOrSaved(savedSecret(saved), usageSourceKey(address), entered);

/** Why a source can't be saved with this key, or null when it can. */
export function usageSourceKeyProblem(
  kind: UsageSourceKind,
  key: SecretForUrl,
  resolve: M = mSource,
): string | null {
  if (key.refused) {
    return resolve(
      kind === "command"
        ? msg(
            "This secret was saved for the old program. Pick another one, or remove this source and add it again.",
          )
        : msg(
            "This secret was saved for the old URL. Pick another one, or remove this source and add it again.",
          ),
    );
  }
  if (kind !== "cliproxy" || key.value !== "") return null;
  return key.leftBehind
    ? usageSourceKeyNote(kind, resolve)
    : resolve(msg("Enter the management key."));
}

/** Said while a new address leaves the saved key behind and none is entered. */
export const usageSourceKeyNote = (kind: UsageSourceKind, resolve: M = mSource): string =>
  resolve(
    kind === "http"
      ? msg("The saved token isn't sent to a new URL. Enter it again if the new URL needs it.")
      : kind === "command"
        ? msg(
            "The saved token isn't given to a new program or new arguments. Enter it again if the program needs it.",
          )
        : msg("The saved key isn't sent to a new URL. Enter it again."),
  );

export interface UsageSourceCell {
  readonly environment: HarnessesEnvironment;
  readonly id: UsageLimitSourceId;
  readonly source: UsageLimitSourceConfig;
}

/** A place quotas are read from. Environments share one unless its address is local to each. */
export interface UsageSourceRow extends MatrixRow {
  readonly kind: UsageSourceKind;
  readonly target: string;
  readonly cells: ReadonlyArray<UsageSourceCell>;
}

/** Whether each environment reaches a different place through this address. */
function isMachineLocalSource({ kind, url }: SourceAddress): boolean {
  if (kind === "command") return false;
  // Native URL polyfills can misparse IPv6 hosts.
  const host = url?.match(/^https?:\/\/(\[[^\]]*\]|[^:/?#]+)/i)?.[1];
  return host !== undefined && isMachineLocalUrlHost(host);
}

/** Why an environment couldn't read a source it has turned on. */
export const usageSourceError = ({ environment, id, source }: UsageSourceCell) =>
  source.enabled
    ? environment.config?.usageLimitSources?.find((reading) => reading.id === id)?.error
    : undefined;

export function buildUsageSourceRows(
  environments: ReadonlyArray<HarnessesEnvironment>,
): ReadonlyArray<UsageSourceRow> {
  const found = new Map<string, UsageSourceCell[]>();
  for (const environment of environments) {
    for (const [id, source] of Object.entries(
      environment.config?.settings.usageLimitSources ?? {},
    )) {
      const address = usageSourceKey(source);
      const key = isMachineLocalSource(source)
        ? `${environment.environmentId}:${address}`
        : address;
      const cells = found.get(key) ?? [];
      cells.push({ environment, id: UsageLimitSourceId.make(id), source });
      found.set(key, cells);
    }
  }
  const unread = environments.flatMap(({ environmentId, online, config }) =>
    online && config === null
      ? [[environmentId, { kind: "unknown", failed: false } satisfies MatrixState] as const]
      : [],
  );
  return sortMatrixRows(
    [...found].map(([key, cells]): UsageSourceRow => {
      const { source } = cells.find((cell) => cell.source.label?.trim()) ?? cells[0]!;
      const name = usageSourceName(source);
      const target = usageSourceTarget(source);
      return {
        key,
        kind: source.kind,
        target: usageSourceTarget(source),
        cells,
        name,
        // Two unnamed sources on one host only differ in their address.
        grid: { name, detail: target },
        states: new Map<EnvironmentId, MatrixState>([
          ...unread,
          ...cells.map((cell): readonly [EnvironmentId, MatrixState] => [
            cell.environment.environmentId,
            usageSourceError(cell) !== undefined
              ? { kind: "failed", text: msg("Couldn't read limits") }
              : { kind: cell.source.enabled ? "on" : "off" },
          ]),
        ]),
        added: new Set(cells.map(({ environment }) => environment.environmentId)),
      };
    }),
  );
}

/** The second line of a plain row: why its limits can't be read, or what it is. */
export function usageSourceRowNote(
  { kind, target, cells }: UsageSourceRow,
  resolve: M = mSource,
): { readonly tone: "danger" | "muted"; readonly text: string } {
  const error = cells.map(usageSourceError).find((text) => text !== undefined);
  return error === undefined
    ? { tone: "muted", text: `${usageSourceKindLabel(kind, resolve)} · ${target}` }
    : { tone: "danger", text: error };
}

/** Why a session can't change an environment's sources, in one short line, or null when it can. */
export const usageSourceLock = (
  environment: HarnessesEnvironment,
  /** One of them, or all when left out. */
  id = "",
) => harnessSettingLock(environment, `usageLimitSources.${id}`);

interface SentUsageSource {
  readonly source: UsageLimitSourceConfig;
  /** Where the same one was before, so finding it there later proves nothing. */
  readonly had: ReadonlyArray<EnvironmentId>;
}

export interface UsageSourceForm {
  /** Null while adding one. */
  readonly editing: UsageSourceRow | null;
  readonly kind: UsageSourceKind;
  readonly url: string;
  readonly command: string;
  /** One argument per line. */
  readonly args: string;
  readonly label: string;
  readonly key: SecretSettingDraft;
  readonly attempted: boolean;
  readonly choice: EnvironmentFormChoice<HarnessesEnvironment, SentUsageSource>;
}

const NO_KEY = secretSettingDraft(undefined);

export function usageSourceForm(
  environments: ReadonlyArray<HarnessesEnvironment>,
  editing: UsageSourceRow | null,
): UsageSourceForm {
  const cells = editing?.cells ?? [];
  const [only, ...others] = cells;
  return {
    editing,
    kind: editing?.kind ?? "cliproxy",
    url: only?.source.url ?? "",
    command: only?.source.command ?? "",
    args: (only?.source.args ?? []).join("\n"),
    label: cells.map(({ source }) => source.label).find(Boolean) ?? "",
    // A reference names a secret of one environment.
    key:
      only === undefined || others.length > 0
        ? NO_KEY
        : secretSettingDraft(only.source.managementKey),
    attempted: false,
    choice: environmentFormChoice(
      editing !== null
        ? cells.map(({ environment }) => environment.environmentId)
        : environments.length === 1
          ? [environments[0]!.environmentId]
          : [],
    ),
  };
}

/** A reference names a secret of one environment, so it goes once the environments change. */
export const toggleUsageSourceEnvironment = (
  form: UsageSourceForm,
  environmentId: EnvironmentId,
): UsageSourceForm => ({
  ...form,
  key: form.key.sourceId === null ? form.key : NO_KEY,
  choice: toggleFormEnvironment(form.choice, environmentId),
});

export function hasUsageSourceInput(form: UsageSourceForm): boolean {
  const opened = usageSourceForm([], form.editing);
  const { key } = form;
  return (
    (["url", "command", "args", "label"] as const).some(
      (field) => form[field].trim() !== opened[field].trim(),
    ) ||
    (key.sourceId === null
      ? !isBlankSecretDraft(key)
      : key.sourceId !== opened.key.sourceId || key.text !== opened.key.text)
  );
}

export type UsageSourceProblem = "address" | "key";

const sameSource = (held: UsageLimitSourceConfig, sent: UsageLimitSourceConfig) =>
  sameUsageSourceAddress(held, sent) && (held.label ?? "") === (sent.label ?? "");

/** What the form shows, from the environments as they are now. */
export function usageSourceView(
  form: UsageSourceForm,
  environments: ReadonlyArray<HarnessesEnvironment>,
  resolve: M = mSource,
) {
  const { editing } = form;
  const { attempt } = form.choice;
  const cellOn = ({ environmentId }: HarnessesEnvironment) =>
    editing?.cells.find(({ environment }) => environment.environmentId === environmentId);
  const targets = environmentFormTargets({
    environments,
    choice: form.choice,
    // A reply can get lost after the write landed.
    landed: (attempt?.outcome.failed ?? []).flatMap(({ environment: { environmentId } }) => {
      const now = environments.find((entry) => entry.environmentId === environmentId);
      const { source, had } = attempt!.draft;
      return !had.includes(environmentId) &&
        Object.values(now?.config?.settings.usageLimitSources ?? {}).some((held) =>
          sameSource(held, source),
        )
        ? [environmentId]
        : [];
    }),
    ready: ({ config }) => config !== null,
    lock: (environment) => usageSourceLock(environment, cellOn(environment)?.id),
    lists: (environment) => editing === null || cellOn(environment) !== undefined,
  });
  const picked = targets.listed.flatMap((entry) => (entry.picked ? [entry.environment] : []));
  // As they are now, or as they were when the form opened while an environment is offline.
  const saved = picked.flatMap((environment) => {
    const cell = cellOn(environment);
    return cell === undefined
      ? []
      : [readSource(environment.config?.settings.usageLimitSources ?? {}, cell.id) ?? cell.source];
  });
  const secretSources =
    picked.length === 1
      ? settingSecretSources(picked[0]!.config, saved[0]?.managementKey, resolve)
      : [];
  const url = form.url.trim();
  const command = form.command.trim();
  const args = parseCommandArgs(form.args);
  const label = form.label.trim();
  const key = secretSettingDraftValue(form.key, secretSources);
  const managementKey = typeof key === "string" ? key.trim() : key;
  const problems = new Map<UsageSourceProblem, string>();
  const address: SourceAddress =
    form.kind === "command"
      ? { kind: form.kind, command, ...(args.length > 0 ? { args } : {}) }
      : { kind: form.kind, url };
  const taken = targets.chosen.flatMap(
    (environment) =>
      usageSourceWithAddress(
        environment.config?.settings.usageLimitSources ?? {},
        address,
        cellOn(environment)?.id,
      ) ?? [],
  )[0];
  const addressProblem =
    usageSourceAddressProblem(address, resolve) ??
    (taken && usageSourceAddressTaken(taken, resolve));
  if (addressProblem !== undefined) problems.set("address", addressProblem);
  const keys = (saved.length === 0 ? [null] : saved).map((held) =>
    usageSourceFormSecret(editing, held, address, managementKey ?? ""),
  );
  if (managementKey === undefined) {
    problems.set(
      "key",
      secretSources.find(({ id }) => id === form.key.sourceId)?.invalidReferenceMessage ??
        resolve(msg("Enter a valid secret reference.")),
    );
  } else {
    const keyProblem = keys
      .map((entry) => usageSourceKeyProblem(form.kind, entry, resolve))
      .find((problem) => problem !== null);
    if (keyProblem !== undefined) problems.set("key", keyProblem);
  }
  return {
    targets,
    secretSources,
    problems,
    /** Whether a key is saved for this address, which stays unless another is typed. */
    storedKey: keys.some(({ stored }) => stored),
    keyNote:
      managementKey === "" && keys.some(({ leftBehind }) => leftBehind)
        ? usageSourceKeyNote(form.kind, resolve)
        : null,
    source:
      problems.size > 0 || managementKey === undefined
        ? null
        : ({
            kind: form.kind,
            ...(label === "" ? {} : { label }),
            ...(form.kind === "command"
              ? { command, ...(args.length > 0 ? { args } : {}) }
              : { url }),
            managementKey,
            enabled: true,
          } satisfies UsageLimitSourceConfig),
  };
}

type UpdateUsageSources = (
  environmentId: EnvironmentId,
  patch: {
    readonly usageLimitSources: Readonly<Record<UsageLimitSourceId, UsageLimitSourceConfig | null>>;
  },
) => Promise<AtomCommandResult<unknown, unknown>>;

export const sameSentUsageSource = (left: SentUsageSource, right: SentUsageSource) =>
  JSON.stringify(left.source) === JSON.stringify(right.source);

const readSource = (sources: UsageSources, id: UsageLimitSourceId) =>
  Object.hasOwn(sources, id) ? sources[id] : undefined;

const REMOVED: RefusedWrite = { refused: msg("This usage source no longer exists.") };

/** Adds the source to each environment, or saves the edited one there. */
export async function saveUsageSource(
  environments: ReadonlyArray<HarnessesEnvironment>,
  { editing, choice }: UsageSourceForm,
  source: UsageLimitSourceConfig,
  /** The environment's sources now, not when the form last rendered. */
  currentSources: (environmentId: EnvironmentId) => UsageSources | undefined,
  update: UpdateUsageSources,
): Promise<{
  readonly sent: SentUsageSource;
  readonly outcome: EnvironmentWriteOutcome<HarnessesEnvironment>;
}> {
  const sent: SentUsageSource = {
    source,
    // The last try can have failed on an environment this one leaves out.
    had: [
      ...new Set([
        ...(choice.attempt && sameSource(choice.attempt.draft.source, source)
          ? choice.attempt.draft.had
          : []),
        ...environments.flatMap(({ environmentId }) =>
          Object.values(currentSources(environmentId) ?? {}).some((held) =>
            sameSource(held, source),
          )
            ? [environmentId]
            : [],
        ),
      ]),
    ],
  };
  const outcome = await writeToEnvironments(environments, async ({ environmentId }) => {
    const current = currentSources(environmentId) ?? {};
    const id =
      editing === null
        ? usageSourceId(source, current)
        : editing.cells.find(({ environment }) => environment.environmentId === environmentId)?.id;
    const saved = id === undefined ? undefined : readSource(current, id);
    // Saving would add back one that was removed meanwhile.
    if (id === undefined || (editing !== null && saved === undefined)) return REMOVED;
    return update(environmentId, {
      usageLimitSources: {
        [id]: {
          ...source,
          managementKey: usageSourceFormSecret(editing, saved, source, source.managementKey).value,
          enabled: editing === null || (saved?.enabled ?? true),
        },
      },
    });
  });
  return { sent, outcome };
}

/** One per environment, which can have the same address twice. */
export const usageSourceSwitchTargets = ({
  cells,
}: UsageSourceRow): ReadonlyArray<SwitchTarget<HarnessesEnvironment>> => [
  ...new Map(
    cells
      .filter(({ environment }) => environment.online)
      .map(({ environment, id, source }) => {
        const lock = usageSourceLock(environment, id);
        return [
          environment.environmentId,
          { environment, on: source.enabled, blocked: { on: lock, off: lock } },
        ] as const;
      }),
  ).values(),
];

export const setUsageSourceEnabled = (
  { cells }: UsageSourceRow,
  { environmentId }: HarnessesEnvironment,
  enabled: boolean,
  update: UpdateUsageSources,
) =>
  update(environmentId, {
    usageLimitSources: Object.fromEntries(
      cells.flatMap(({ environment, id, source }) =>
        environment.environmentId === environmentId ? [[id, { ...source, enabled }]] : [],
      ),
    ),
  });

export const removeUsageSource = (
  cells: ReadonlyArray<UsageSourceCell>,
  update: UpdateUsageSources,
): Promise<EnvironmentWriteOutcome<HarnessesEnvironment>> =>
  writeToEnvironments(
    // One environment can have the same address twice, and one write removes both.
    [...new Set(cells.map(({ environment }) => environment))],
    ({ environmentId }) =>
      update(environmentId, {
        usageLimitSources: Object.fromEntries(
          cells.flatMap(({ environment, id }) =>
            environment.environmentId === environmentId ? [[id, null]] : [],
          ),
        ),
      }),
  );

/** The saved value for a harness that shows nobody's limits. */
const NO_USAGE_LIMITS = "unmapped";

/**
 * Whose plan limits a harness that runs on another harness's login can show. Null for one that
 * reports its own, or that isn't set up yet, unless a choice was saved for it.
 */
export function usageLimitChoice(
  {
    harness,
    harnesses,
    mappings,
  }: {
    readonly harness: ServerHarness | undefined;
    readonly harnesses: ReadonlyArray<ServerHarness>;
    /** Null when the server predates usage limit mappings. */
    readonly mappings: ServerSettings["usageLimitMappings"] | null;
  },
  resolve: M = mSource,
): {
  readonly value: string;
  readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
} | null {
  if (harness === undefined || mappings === null || reportsOwnUsageLimits(harness)) return null;
  const saved = mappings[harness.instanceId];
  const settled =
    harness.enabled &&
    harness.installed &&
    !isHarnessCheckPending(harness) &&
    harness.auth.status !== "unauthenticated";
  if (saved === undefined && !settled) return null;
  const drivers = new Set<string>(
    harnesses.filter(reportsOwnUsageLimits).map(({ driver }) => driver),
  );
  // A saved one that is now off stays selectable rather than vanishing.
  if (saved !== undefined) drivers.add(saved);
  return {
    value: saved ?? NO_USAGE_LIMITS,
    options: [
      { value: NO_USAGE_LIMITS, label: resolve(msg("Don't show limits")) },
      ...[...drivers].map((driver) => ({
        value: driver,
        label: getHarnessClient(driver)?.label ?? driver,
      })),
    ],
  };
}

export const usageLimitChoicePatch = (instanceId: HarnessInstanceId, value: string) => ({
  usageLimitMappings: { [instanceId]: value === NO_USAGE_LIMITS ? null : value },
});
