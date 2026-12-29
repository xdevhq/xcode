import {
  AuthHarnessesManageScope,
  type AuthSessionState,
  AuthSettingsWriteScope,
  sessionGrantsScope,
} from "@xcode/contracts";
import type { EnvironmentId, ProjectId } from "@xcode/contracts/baseSchemas";
import { isManagedSettingPath } from "@xcode/contracts";
import { defaultInstanceIdForDriver, type HarnessInstanceId } from "@xcode/contracts";
import {
  isHarnessAvailable,
  resolveEnvironmentMachineKind,
  type ServerHarness,
} from "@xcode/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type M, msg, type Msg, part, plural } from "gt-i18n";
import type {
  EnvironmentPresentation,
  EnvironmentServerConfig,
} from "./connection/presentation.ts";
import {
  type MatrixEnvironment,
  type MatrixRow,
  matrixState,
  type MatrixState,
  matrixStateLabel,
  needsAttention,
  type MatrixAside,
} from "./environmentMatrix.ts";
import { harnessClients } from "./harnessClients.ts";
import {
  deriveHarnessInstanceRows,
  describeHarnessInstance,
  type HarnessInstanceEnablement,
  type HarnessInstanceRow,
  readHarnessConfigText,
  resolveHarnessInstanceEnablement,
  selectedProjectIds,
} from "./harnessInstanceSettings.ts";
import {
  getHarnessStatusKey,
  installedHarnessVersion,
  harnessStatusTone,
} from "./harnessStatus.ts";
import {
  isHarnessCheckPending,
  normalizeHarnessAccentColor,
  resolveHarnessInstanceDisplayName,
} from "./state/harnessInstanceDisplay.ts";
import { hasHarnessCompatibilityWarning, harnessVersionState } from "./harnessUpdate.ts";

export interface HarnessesEnvironment extends MatrixEnvironment {
  /** Null while offline, or until its config arrives. */
  readonly config: EnvironmentServerConfig | null;
  readonly harnesses: ReadonlyArray<ServerHarness>;
  readonly canManage: boolean;
  /** For settings that belong to no harness, such as how often they are checked. */
  readonly canWriteSettings: boolean;
}

/** Reads what Settings → Harnesses shows about the environments whose ids are given as a JSON array. */
export function createHarnessesEnvironmentsAtom(input: {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly harnessesValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<ServerHarness> | null>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
}): (ids: string) => Atom.Atom<ReadonlyArray<HarnessesEnvironment>> {
  const environmentAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): HarnessesEnvironment | null => {
      const presentation = get(input.presentationsAtom).get(environmentId);
      if (presentation === undefined) return null;
      const online = presentation.connection.phase === "connected";
      const session = online ? get(input.sessionStateAtom(environmentId)) : null;
      const grant =
        session === null || session._tag === "Failure"
          ? null
          : AsyncResult.getOrElse(session, () => null);
      return {
        environmentId,
        label: presentation.entry.target.label,
        machine: resolveEnvironmentMachineKind(presentation.serverConfig),
        online,
        config: online ? presentation.serverConfig : null,
        harnesses: (online ? get(input.harnessesValueAtom(environmentId)) : null) ?? [],
        canManage: grant !== null && sessionGrantsScope(grant, AuthHarnessesManageScope),
        canWriteSettings: grant !== null && sessionGrantsScope(grant, AuthSettingsWriteScope),
      };
    }).pipe(Atom.withLabel(`harnesses-environment:${environmentId}`)),
  );
  return Atom.family((ids: string) =>
    Atom.make((get) =>
      (JSON.parse(ids) as EnvironmentId[]).flatMap((id) => get(environmentAtom(id)) ?? []),
    ).pipe(Atom.withLabel(`harnesses-environments:${ids}`)),
  );
}

type ProjectGroups = Parameters<typeof selectedProjectIds>[0];

/** An instance on one environment. */
export interface HarnessCell {
  readonly environment: HarnessesEnvironment & { readonly config: EnvironmentServerConfig };
  readonly instance: HarnessInstanceRow;
  readonly harness: ServerHarness | undefined;
  /** The selected project's checkouts there, or null without one. */
  readonly projectIds: ReadonlyArray<ProjectId> | null;
  readonly name: string;
  /** On there, or in some of the selected project's checkouts. */
  readonly enabled: boolean;
  readonly state: MatrixState;
}

/** One account: an instance, matched across environments. */
export interface HarnessAccountRow extends MatrixRow {
  /** One per instance, for `openHarnessPage`. */
  readonly keys: ReadonlyArray<string>;
  readonly driver: string;
  readonly iconUrl: string | undefined;
  readonly accentColor: string | undefined;
  readonly cells: ReadonlyArray<HarnessCell>;
  /** Who it is signed in as, or null when no environment says. */
  readonly account: Account | null;
}

interface Account {
  readonly email: string | undefined;
  readonly workspace: string | undefined;
  /** Null without a custom one; undefined while that couldn't be read. */
  readonly endpoint: string | null | undefined;
}

/** Who an instance is signed in as, or null when its harness doesn't say. */
function accountOf(harness: ServerHarness | undefined): Account | null {
  if (harness === undefined || harness.auth.status === "unauthenticated") return null;
  const { email, workspaceId, endpoint, endpointUnknown } = harness.auth;
  return email === undefined && workspaceId === undefined && endpoint === undefined
    ? null
    : {
        email: email?.toLowerCase(),
        workspace: workspaceId,
        endpoint: endpoint ?? (endpointUnknown === true ? undefined : null),
      };
}

/** Whether a part both report differs, such as two workspaces of one email. */
const accountsDiffer = (left: Account, right: Account): boolean =>
  (["email", "workspace", "endpoint"] as const).some(
    (part) => left[part] !== undefined && right[part] !== undefined && left[part] !== right[part],
  );

/** Whether they share a part, and nothing says they differ. */
const accountsAgree = (left: Account, right: Account): boolean =>
  !accountsDiffer(left, right) &&
  (["email", "workspace", "endpoint"] as const).some(
    (part) => left[part] != null && left[part] === right[part],
  );

/** What two reports of one account say together. */
const mergeAccounts = (left: Account, right: Account): Account => ({
  email: left.email ?? right.email,
  workspace: left.workspace ?? right.workspace,
  endpoint: left.endpoint === undefined ? right.endpoint : left.endpoint,
});

interface Match {
  readonly cells: HarnessCell[];
  readonly account: Account | null;
}

/** Names one instance on one environment, for `openHarnessPage`. */
export const harnessCellKey = (environmentId: EnvironmentId, instanceId: HarnessInstanceId) =>
  JSON.stringify([environmentId, instanceId]);

const hasEnvironment = (match: Match, cell: HarnessCell) =>
  match.cells.some(
    ({ environment }) => environment.environmentId === cell.environment.environmentId,
  );
const sameName = (left: HarnessCell, right: HarnessCell) =>
  left.name.toLowerCase() === right.name.toLowerCase();

/** Two default instances may be called anything; any other pair needs one name. */
const namesFit = (left: HarnessCell, right: HarnessCell) =>
  (left.instance.isDefault && right.instance.isDefault) || sameName(left, right);

/** Joins rows of one account until no more fit, since joining two can show what a third belongs to. */
function joinMatches(matches: ReadonlyArray<Match>): ReadonlyArray<Match> {
  for (const [index, left] of matches.entries()) {
    const right = matches
      .slice(index + 1)
      .find(
        (candidate) =>
          left.account !== null &&
          candidate.account !== null &&
          accountsAgree(left.account, candidate.account) &&
          candidate.cells.every(
            (cell) =>
              !hasEnvironment(left, cell) && left.cells.every((other) => namesFit(other, cell)),
          ),
      );
    if (right === undefined) continue;
    const joined = {
      cells: [...left.cells, ...right.cells],
      account: mergeAccounts(left.account!, right.account!),
    };
    return joinMatches(
      matches.flatMap((match) => (match === left ? [joined] : match === right ? [] : [match])),
    );
  }
  return matches;
}

/**
 * Matches one harness's instances across environments, whatever order they come in. Instances
 * signed in to different accounts never share a row, and every pair in a row has fitting names. One
 * that would fit two different accounts, because part of its own isn't known, gets its own row. One
 * whose account isn't known at all goes by name, and only when a single signed-in row has it.
 */
function matchAccounts(cells: ReadonlyArray<HarnessCell>): ReadonlyArray<Match> {
  const known = cells.flatMap((cell) => {
    const account = accountOf(cell.harness);
    return account === null ? [] : [{ cell, account }];
  });
  const alone: Match[] = [];
  const defaults: Match[] = [];
  const others: Match[] = [];
  for (const { cell, account } of known) {
    const partners = known.filter(
      (other) =>
        other.cell.environment.environmentId !== cell.environment.environmentId &&
        namesFit(other.cell, cell) &&
        accountsAgree(other.account, account),
    );
    const ambiguous = partners.some((left) =>
      partners.some((right) => accountsDiffer(left.account, right.account)),
    );
    (ambiguous ? alone : cell.instance.isDefault ? defaults : others).push({
      cells: [cell],
      account,
    });
  }
  // Default ones share a row whatever their names, so they go first: another one can then tell
  // whether its name fits all of them.
  const matches: Match[] = [...joinMatches([...joinMatches(defaults), ...others]), ...alone];
  const signedIn = new Set(known.map(({ cell }) => cell));
  const signedInMatches = [...matches];
  for (const cell of cells) {
    if (signedIn.has(cell)) continue;
    const named = (match: Match) => match.cells.some((other) => sameName(other, cell));
    const accounts = signedInMatches.filter(named);
    const match =
      accounts.length === 1 &&
      !hasEnvironment(accounts[0]!, cell) &&
      accounts[0]!.cells.every((other) => namesFit(other, cell))
        ? accounts[0]
        : matches.find(
            (candidate) =>
              candidate.account === null && named(candidate) && !hasEnvironment(candidate, cell),
          );
    if (match === undefined) matches.push({ cells: [cell], account: null });
    else match.cells.push(cell);
  }
  return matches;
}

const MIXED: MatrixState = {
  kind: "off",
  text: msg({ context: "on in some checkouts, off in others" })`Mixed`,
};

export function harnessCellState(
  harness: ServerHarness | undefined,
  { enabled, mixed, projectScoped }: HarnessInstanceEnablement,
): MatrixState {
  if (!enabled && !mixed) return { kind: "off" };
  if (harness === undefined) return { kind: "unknown", failed: false };
  if (!isHarnessAvailable(harness)) {
    return { kind: "failed", text: msg({ context: "harness status" })`Unavailable` };
  }
  if (harness.status === "disabled") {
    // The device has it off, so nothing checked it for the project that turns it on.
    return !projectScoped ? { kind: "unknown", failed: false } : mixed ? MIXED : { kind: "on" };
  }
  // An ACP agent that is not prepared reports the same fields as one still being checked.
  if (harness.driver !== "acpRegistry" && isHarnessCheckPending(harness)) {
    return { kind: "unknown", failed: false };
  }
  if (!harness.installed) return { kind: "failed", text: msg("Not installed") };
  if (harness.auth.status === "unauthenticated") return { kind: "sign-in" };
  const status = getHarnessStatusKey({ ...harness, enabled: true });
  if (status === "error") {
    return { kind: "failed", text: msg({ context: "harness status" })`Unavailable` };
  }
  if (status === "warning") return { kind: "failed", text: msg("Needs attention") };
  return mixed
    ? MIXED
    : { kind: "on", text: msg({ context: "a harness that can be used" })`Ready` };
}

/** The agents of the ACP Registry are harnesses of their own. */
function harnessKey({ driver, explicitInstance }: HarnessInstanceRow): string {
  if (driver !== "acpRegistry") return driver;
  const local = readHarnessConfigText(explicitInstance?.config, "source") === "local";
  const agent = local ? null : readHarnessConfigText(explicitInstance?.config, "agentId");
  return JSON.stringify([driver, agent]);
}

const instanceName = ({ instanceId, driver, explicitInstance }: HarnessInstanceRow): string =>
  resolveHarnessInstanceDisplayName({
    instanceId,
    driver,
    displayName: explicitInstance?.displayName,
  });

/**
 * "Claude" for a harness's only account, else "Claude · Work". The grid's column is narrow, so it
 * leads with the part that tells the accounts apart: `account`, with `harness` under it.
 */
function accountName(
  match: Match,
  alone: boolean,
): { readonly name: string; readonly account?: string; readonly harness?: string } {
  const { driver } = match.cells[0]!.instance;
  const names = match.cells.map(({ name }) => name);
  if (driver === "acpRegistry") return { name: names[0]! };
  const harness = resolveHarnessInstanceDisplayName({
    instanceId: defaultInstanceIdForDriver(driver),
    driver,
    displayName: undefined,
  });
  const own = alone ? undefined : names.find((name) => name !== harness);
  if (own === undefined) return { name: harness };
  if (!own.toLowerCase().startsWith(harness.toLowerCase())) {
    return { name: `${harness} · ${own}`, account: own, harness };
  }
  const rest = /^[\s·:–—-]+(\S.*)$/u.exec(own.slice(harness.length))?.[1];
  return rest === undefined ? { name: own } : { name: own, account: rest, harness };
}

/** Every account on the environments in scope: what needs you first, then the harnesses' order. */
export function buildHarnessRows(
  environments: ReadonlyArray<HarnessesEnvironment>,
  groups: ProjectGroups,
  selectedProjectKey: string | null,
): ReadonlyArray<HarnessAccountRow> {
  const byHarness = new Map<string, HarnessCell[]>();
  for (const environment of environments) {
    const { config, harnesses, environmentId } = environment;
    if (config === null) continue;
    const projectIds = selectedProjectIds(groups, selectedProjectKey, environmentId);
    for (const instance of deriveHarnessInstanceRows(config.settings, harnesses)) {
      const harness = harnesses.find((entry) => entry.instanceId === instance.instanceId);
      const enablement = resolveHarnessInstanceEnablement(
        config.settings,
        instance,
        projectIds,
        config.environment.capabilities.projectHarnessInstanceOverrides === true,
      );
      const key = harnessKey(instance);
      const cells = byHarness.get(key) ?? [];
      cells.push({
        environment: { ...environment, config },
        instance,
        harness,
        projectIds,
        name: instanceName(instance),
        enabled: enablement.enabled || enablement.mixed,
        state: harnessCellState(harness, enablement),
      });
      byHarness.set(key, cells);
    }
  }

  const order = (driver: string) => {
    const index = harnessClients.definitions.findIndex(({ driverKind }) => driverKind === driver);
    return index < 0 ? harnessClients.definitions.length : index;
  };
  const rank = (states: Iterable<MatrixState>) => ([...states].some(needsAttention) ? 0 : 1);
  return [...byHarness.values()]
    .map((cells) => ({
      driver: cells[0]!.instance.driver,
      rank: rank(cells.map(({ state }) => state)),
      rows: accountRows(cells, environments),
    }))
    .sort((left, right) => left.rank - right.rank || order(left.driver) - order(right.driver))
    .flatMap(({ rows }) =>
      [...rows].sort(
        (left, right) =>
          rank(left.states.values()) - rank(right.states.values()) ||
          Number(right.cells.some(({ instance }) => instance.isDefault)) -
            Number(left.cells.some(({ instance }) => instance.isDefault)),
      ),
    );
}

function accountRows(
  cells: ReadonlyArray<HarnessCell>,
  environments: ReadonlyArray<HarnessesEnvironment>,
): ReadonlyArray<HarnessAccountRow> {
  const matches = matchAccounts(cells);
  const names = matches.map((match) => accountName(match, matches.length === 1));
  return matches.map((match, index) => {
    const first = match.cells[0]!;
    const keys = match.cells.map(({ environment, instance }) =>
      harnessCellKey(environment.environmentId, instance.instanceId),
    );
    const { name, account, harness } = names[index]!;
    // Two accounts with one name, such as each machine's own Claude, are told apart by place.
    const detail =
      environments.length > 1 && names.filter((other) => other.name === name).length > 1
        ? match.cells.map(({ environment }) => environment.label).join(", ")
        : undefined;
    const states = new Map<EnvironmentId, MatrixState>();
    for (const { environmentId, online, config } of environments) {
      if (!online) continue;
      states.set(
        environmentId,
        match.cells.find((cell) => cell.environment.environmentId === environmentId)?.state ??
          (config === null
            ? { kind: "unknown", failed: false }
            : { kind: "none", text: msg("Not set up") }),
      );
    }
    return {
      key: keys[0]!,
      keys,
      name,
      detail,
      grid:
        account === undefined
          ? undefined
          : { name: account, detail: [harness, detail].filter(Boolean).join(" · ") },
      states,
      added: new Set(match.cells.map(({ environment }) => environment.environmentId)),
      driver: first.instance.driver,
      iconUrl: match.cells.find(({ harness }) => harness?.iconUrl)?.harness?.iconUrl,
      accentColor: match.cells
        .map(({ instance }) => normalizeHarnessAccentColor(instance.explicitInstance?.accentColor))
        .find((color) => color !== undefined),
      cells: match.cells,
      account: match.account,
    };
  });
}

/** What an open account page remembers, to find its account again as environments come and go. */
export interface HarnessPage {
  /** Every instance that has been in its row. */
  readonly keys: ReadonlyArray<string>;
  /** Those that last reported another account, which say nothing about this one while signed out. */
  readonly away: ReadonlyArray<string>;
  /** Who it is signed in as, once known. */
  readonly account: Account | null;
}

export const openHarnessPage = (keys: ReadonlyArray<string>): HarnessPage => ({
  keys,
  away: [],
  account: null,
});

/**
 * An account page's row, if any, with what the page should remember next (`page` itself when nothing
 * changed). A row known to be the page's account comes first, then one that doesn't say. One signed
 * in to another account never matches, so a page can't drift onto it.
 */
export function findHarnessRow(
  rows: ReadonlyArray<HarnessAccountRow>,
  page: HarnessPage,
): { readonly row: HarnessAccountRow | undefined; readonly page: HarnessPage } {
  const instances = new Map(
    rows.flatMap((row) => row.keys.map((key, index) => [key, { row, cell: row.cells[index]! }])),
  );
  const { account } = page;
  const away = page.keys.filter((key) => {
    const reported = accountOf(instances.get(key)?.cell.harness);
    return account === null || reported === null
      ? page.away.includes(key)
      : !accountsAgree(account, reported);
  });
  const candidates = page.keys.flatMap((key) => {
    const row = instances.get(key)?.row;
    return row === undefined ? [] : [{ key, row }];
  });
  const row =
    account === null
      ? candidates[0]?.row
      : (candidates.find(({ row }) => row.account !== null && accountsAgree(account, row.account))
          ?.row ??
        candidates.find(({ key, row }) => row.account === null && !away.includes(key))?.row);
  const next: HarnessPage = {
    keys: [...new Set([...page.keys, ...(row?.keys ?? [])])],
    away,
    account:
      account === null || !row?.account
        ? (row?.account ?? account)
        : mergeAccounts(account, row.account),
  };
  return { row, page: JSON.stringify(next) === JSON.stringify(page) ? page : next };
}

/** The environments a selected project is on; all of them while none is selected. */
export const harnessesEnvironmentsInScope = (
  environments: ReadonlyArray<HarnessesEnvironment>,
  groups: ProjectGroups,
  selectedProjectKey: string | null,
): ReadonlyArray<HarnessesEnvironment> =>
  environments.filter(
    ({ environmentId }) =>
      selectedProjectIds(groups, selectedProjectKey, environmentId)?.length !== 0,
  );

export interface HarnessNote {
  /** The color of the dot before the text. */
  readonly dot: ReturnType<typeof harnessStatusTone>;
  readonly text: string;
}

/** The state of an environment without the account. `harnessCellNote` says the others'. */
export const harnessEnvironmentState = (
  row: HarnessAccountRow,
  environment: HarnessesEnvironment,
): string | Msg | null =>
  row.cells.some((cell) => cell.environment.environmentId === environment.environmentId)
    ? null
    : matrixStateLabel(matrixState(row, environment));

/** How an account is doing on one environment: its plan, or what it needs. One line. */
export function harnessCellNote(cell: HarnessCell, resolve: M): HarnessNote {
  const { environment, instance, projectIds, harness, enabled } = cell;
  const { enablementNote, summary } = describeHarnessInstance(
    { config: environment.config, harnesses: environment.harnesses, row: instance, projectIds },
    resolve,
  );
  const dot = harnessStatusTone(harness, enabled);
  const says = summary.account ?? summary.headline;
  return {
    dot,
    text:
      enablementNote === undefined || dot === "warning" || dot === "danger"
        ? says
        : `${says} · ${enablementNote}`,
  };
}

/** The second line of a plain row: how the account is doing, or how many environments it needs you on. */
export function harnessRowNote(row: HarnessAccountRow, resolve: M): HarnessNote | null {
  const notes = row.cells.map((cell) => harnessCellNote(cell, resolve));
  const [first, ...others] = notes;
  if (
    first === undefined ||
    others.every(({ dot, text }) => dot === first.dot && text === first.text)
  )
    return first ?? null;
  const states = row.cells.map(({ state }) => state.kind);
  const failed = states.filter((kind) => kind === "failed").length;
  if (failed > 0) {
    return {
      dot: notes.some(({ dot }) => dot === "danger") ? "danger" : "warning",
      text: resolve(
        msg`${plural(
          { count: failed },
          {
            one: part`${{ count: failed }} needs attention`,
            other: part`${{ count: failed }} need attention`,
          },
        )}`,
      ),
    };
  }
  const signIn = states.filter((kind) => kind === "sign-in").length;
  if (signIn > 0) {
    return {
      dot: "warning",
      text: resolve(
        msg`${plural(
          { count: signIn },
          {
            one: part`${{ count: signIn }} needs sign-in`,
            other: part`${{ count: signIn }} need sign-in`,
          },
        )}`,
      ),
    };
  }
  return notes.find(({ dot }) => dot === "success") ?? first;
}

/** The version an account runs, or null while its environments differ. */
export function harnessRowVersion(row: HarnessAccountRow, resolve: M): MatrixAside | null {
  const versions = new Set(row.cells.map(({ harness }) => installedHarnessVersion(harness)));
  const [text] = versions;
  if (versions.size !== 1 || text == null) return null;
  const notices = row.cells.flatMap(({ harness, enabled }) => {
    const { advisory, problem } = harnessVersionState(
      harness,
      { enabled, dispatching: false },
      resolve,
    );
    const says = problem ?? advisory?.title;
    const strong = problem !== null || (enabled && hasHarnessCompatibilityWarning(harness));
    return says === undefined
      ? []
      : [
          {
            tone: strong ? ("warning" as const) : ("muted" as const),
            text: says,
            isUpdate: problem !== null || advisory?.checkFailed !== true,
          },
        ];
  });
  // An environment that could not check must not hide another's update.
  const notice =
    notices.find(({ tone }) => tone === "warning") ??
    notices.find(({ isUpdate }) => isUpdate) ??
    notices[0] ??
    null;
  return { text, notice };
}

/** Why a session can't change a setting of an environment's harnesses, in one short line, or null. */
export function harnessSettingLock({ canManage, config }: HarnessesEnvironment, path: string) {
  if (!canManage) return msg("View only");
  const policy = config?.managedPolicy;
  return policy !== undefined && isManagedSettingPath(policy, path)
    ? msg`Managed by ${{ organization: policy.organization }}.`
    : null;
}

/** Says which environments this session can only look at. */
export function harnessesReadOnlyNote(
  environments: ReadonlyArray<HarnessesEnvironment>,
): string | Msg | undefined {
  const locked = environments.filter(({ config, canManage }) => config !== null && !canManage);
  if (locked.length === 0) return undefined;
  return locked.length === 1
    ? msg`This session can view ${{ environment: locked[0]!.label }}'s harnesses but can't change their settings.`
    : msg`This session can view harnesses but can't change their settings on: ${{ environments: locked.map(({ label }) => label).join(", ") }}`;
}
