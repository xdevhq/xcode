import {
  type EnvironmentId,
  type ModelSelection,
  type ServerSettings,
  type ProjectId,
  resolveProjectHarnessInstanceEnabled,
  type UsageLimitsReport,
  type HarnessInstanceId,
  type HarnessConsumeResetCreditInput,
  type HttpQuotaAccount,
  type ServerHarnessSlashCommand,
  isHarnessAvailable,
  isHarnessDriverKind,
  type HarnessDriverKind,
  HARNESS_DISPLAY_NAMES,
  type ServerHarness,
  type ServerHarnessUsageLimits,
  type ServerHarnessUsageWindow,
  type UsageBalanceMeter,
  type UsageSpendMeter,
  type UsageMeter,
  type UsageLimitSourceAccount,
  type UsageLimitSourceSnapshot,
  type UsageLimitSourceSnapshots,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import { isLocalLoopbackHost, isWildcardHost } from "./hostClassification.ts";

const MINUTE = 60_000;

/** A usage window, or a spend meter counted as one. */
export type UsageWindow = ServerHarnessUsageWindow & { readonly spend?: UsageSpendMeter };

type UsageReadings = ServerHarnessUsageLimits | HttpQuotaAccount;

const projectedWindows = new WeakMap<UsageReadings, readonly UsageWindow[]>();

/** Spend with a period and a cap also counts as a window, so pools and exhaustion treat it like one. */
export function usageWindows(limits: UsageReadings | undefined): readonly UsageWindow[] {
  if (!limits) return [];
  if (!limits.meters?.length) return limits.windows;
  const cached = projectedWindows.get(limits);
  if (cached) return cached;
  const reported = reportedWindows(limits);
  const spend = limits.meters.flatMap((meter): UsageWindow[] =>
    meter.type === "spend" && meter.period !== undefined && meter.cap > 0
      ? [
          {
            id: meter.id,
            kind: meter.period,
            label: meter.label,
            usedPercent: Math.min(100, (meter.used / meter.cap) * 100),
            ...(meter.resetsAt ? { resetsAt: meter.resetsAt } : {}),
            spend: meter,
          },
        ]
      : [],
  );
  const windows = spend.length === 0 ? reported : [...reported, ...spend];
  projectedWindows.set(limits, windows);
  return windows;
}

/** Reported windows, minus the copies of periodic spend meters kept for clients that predate meters. */
export function reportedWindows(limits: UsageReadings) {
  const spendIds = new Set(
    (limits.meters ?? []).flatMap((meter) =>
      meter.type === "spend" && meter.period !== undefined ? [meter.id] : [],
    ),
  );
  return spendIds.size === 0
    ? limits.windows
    : limits.windows.filter((window) => !spendIds.has(window.id));
}

const quotaReadings = new WeakMap<
  HttpQuotaAccount,
  { readonly windows: readonly UsageWindow[]; readonly meters: readonly UsageMeter[] }
>();

/** A quota account's windows with periodic spend counted as one, and the meters left over. */
export function quotaAccountReadings(account: HttpQuotaAccount) {
  const cached = quotaReadings.get(account);
  if (cached) return cached;
  const windows = usageWindows(account);
  const projected = new Set<UsageMeter>(
    windows.flatMap((window) => (window.spend ? [window.spend] : [])),
  );
  const readings = {
    windows,
    meters: (account.meters ?? []).filter((meter) => !projected.has(meter)),
  };
  quotaReadings.set(account, readings);
  return readings;
}

export function hasUsageReadings(limits: Pick<ServerHarnessUsageLimits, "windows" | "meters">) {
  return limits.windows.length > 0 || (limits.meters?.length ?? 0) > 0;
}

const LEGACY_ZERO_CAP: UsageSpendMeter = {
  type: "spend",
  id: "monthly_spend",
  label: "Monthly spend",
  used: 0,
  cap: 0,
  currency: "USD",
  period: "monthly",
};

/** A $0 cap allows no spend, so it has no percentage and never becomes a window. */
export function zeroCapSpend(limits: ServerHarnessUsageLimits, id: string) {
  // Servers that predate meters flag Claude's $0 monthly cap instead.
  if (!limits.meters?.length) {
    return limits.zeroSpendCap && id === LEGACY_ZERO_CAP.id ? LEGACY_ZERO_CAP : undefined;
  }
  return limits.meters.find(
    (meter): meter is UsageSpendMeter =>
      meter.type === "spend" && meter.id === id && meter.cap === 0,
  );
}

export function balanceIsLow(meter: UsageBalanceMeter): boolean {
  return meter.warnBelow !== undefined && meter.amount <= meter.warnBelow;
}

// Seat-based Codex plans spend credits only after their plan windows. An empty
// credit balance is a hard limit only on plans without those windows.
export function planUsageWindows<Window extends ServerHarnessUsageWindow>(
  driver: string | undefined,
  windows: ReadonlyArray<Window>,
): ReadonlyArray<Window> {
  return driver === "codex" && windows.some(({ id }) => id === "primary" || id === "secondary")
    ? windows.filter(({ id }) => id !== "individual")
    : windows;
}

const SCOPED_WINDOW_PREFIX = "seven_day_";
const scopeToken = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_");

export function claudeScopedWindowId(displayName: string): string {
  return `${SCOPED_WINDOW_PREFIX}${scopeToken(displayName)}`;
}

/** A model-scoped weekly allowance blocks only its own model; an unknown model is not blocked. */
export function windowLimitsModel(
  window: Pick<ServerHarnessUsageWindow, "id">,
  model: string | null,
): boolean {
  if (!window.id.startsWith(SCOPED_WINDOW_PREFIX)) return true;
  return model !== null && scopeToken(model).includes(window.id.slice(SCOPED_WINDOW_PREFIX.length));
}

export function exhaustedUsageWindow(
  harness: ServerHarness | undefined,
  now: number,
  model?: string | null,
) {
  const windows = planUsageWindows(harness?.driver, usageWindows(harness?.usageLimits));
  // Claude's monthly spend cap covers extra usage when the account has plan windows.
  const hasClaudePlanWindows =
    harness?.driver === "claudeAgent" &&
    windows.some((window) => window.id === "five_hour" || window.id === "seven_day");
  const exhausted = windows.filter(
    (window) =>
      !(hasClaudePlanWindows && window.id === "monthly_spend") &&
      (window.usedPercent ?? 0) >= 100 &&
      (model == null || window.modelIds === undefined || window.modelIds.includes(model)) &&
      (model == null ||
        window.providerIds === undefined ||
        window.providerIds.includes(model.split("/")[0] ?? "")) &&
      (!window.resetsAt ||
        !Number.isFinite(Date.parse(window.resetsAt)) ||
        Date.parse(window.resetsAt) > now),
  );
  if (model === undefined) return exhausted[0];
  // A null model asks when the first usable pool reopens for the account.
  // Within a pool, every exhausted window must reset before it is usable.
  if (model === null) {
    const limits = exhausted
      .filter((window) => !window.modelIds && !window.providerIds)
      .sort((a, b) => (Date.parse(b.resetsAt ?? "") || 0) - (Date.parse(a.resetsAt ?? "") || 0));
    switch (harness?.driver) {
      case "claudeAgent": {
        // Extra spend is a fallback when the subscription includes rolling allowances.
        const rolling = windows.some(({ id }) => id === "five_hour" || id === "seven_day");
        return limits.find(
          ({ id }) => !id.startsWith("seven_day_") && !(rolling && id === "monthly_spend"),
        );
      }
      case "cursor":
        if (
          !windows.some(({ id }) => id === "apiPercentUsed") ||
          !windows.some(({ id }) => id === "autoPercentUsed")
        )
          return limits.find(({ id }) => id === "totalPercentUsed");
        return limits.filter(({ id }) => id === "apiPercentUsed" || id === "autoPercentUsed")[1];
      case "antigravity": {
        const requiredPools =
          windows.some(({ id }) => id.startsWith("gemini-")) &&
          windows.some(({ id }) => id.startsWith("3p-"))
            ? 2
            : 1;
        const pools = new Set<string>();
        return limits.find(({ id }) => {
          const pool = /^(gemini|3p)-/.exec(id)?.[1];
          if (!pool) return true;
          pools.add(pool);
          return pools.size === requiredPools;
        });
      }
      default:
        return limits[0];
    }
  }
  switch (harness?.driver) {
    case "claudeAgent":
      return exhausted.find((window) => windowLimitsModel(window, model));
    case "cursor": {
      const api = exhausted.find((window) => window.id === "apiPercentUsed");
      const auto = exhausted.find((window) => window.id === "autoPercentUsed");
      const total =
        !windows.some(({ id }) => id === "apiPercentUsed") ||
        !windows.some(({ id }) => id === "autoPercentUsed")
          ? exhausted.find((window) => window.id === "totalPercentUsed")
          : undefined;
      return total ?? (/^(auto|default|grok|composer)/.test(model) ? auto && api : api);
    }
    case "antigravity": {
      // `agy usage` meters Gemini and Claude/GPT ("3p-") models in separate buckets.
      // A saved default is an alias of the model the instance advertises as its default.
      const slug = harness.models.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
      const family = slug.match(/^(gemini|claude|gpt)-/)?.[1];
      return exhausted.find((window) => {
        const pool = window.id.match(/^(gemini|3p)-/)?.[1];
        return (
          pool === undefined ||
          family === undefined ||
          (pool === "gemini") === (family === "gemini")
        );
      });
    }
    case "opencode":
      return exhausted.find(
        (window) => !window.id.startsWith("go_") || model.startsWith("opencode-go/"),
      );
    default:
      return exhausted[0];
  }
}

export function resolveNewThreadModelSelection(input: {
  readonly defaultSelection: ModelSelection | null;
  readonly explicitSelection?: ModelSelection | null;
  readonly fallbackSelection: ModelSelection | null;
  readonly harnesses: readonly ServerHarness[];
  readonly now: number;
  readonly settings?: ServerSettings;
  readonly projectId?: ProjectId | null;
}) {
  const selection = input.explicitSelection ?? input.defaultSelection;
  const unchanged = { selection, fallback: null };
  if (input.explicitSelection || !selection || !input.fallbackSelection) return unchanged;
  const harness = input.harnesses.find((entry) => entry.instanceId === selection.instanceId);
  const window = exhaustedUsageWindow(harness, input.now, selection.model);
  const fallback = input.harnesses.find(
    (entry) => entry.instanceId === input.fallbackSelection?.instanceId,
  );
  if (
    !harness ||
    !window ||
    !fallback?.enabled ||
    !fallback.installed ||
    fallback.auth.status === "unauthenticated" ||
    !isHarnessAvailable(fallback) ||
    exhaustedUsageWindow(fallback, input.now, input.fallbackSelection.model) ||
    (input.settings &&
      !resolveProjectHarnessInstanceEnabled(
        input.settings,
        input.projectId ?? null,
        fallback.instanceId,
      ))
  )
    return unchanged;
  return {
    selection: input.fallbackSelection,
    fallback: { harness, resetsAt: window.resetsAt ?? null },
  };
}

export const CHATGPT_USAGE_URL = "https://chatgpt.com/#settings/Usage";
export const CHATGPT_USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";
/** A ChatGPT Business admin caps plan use in other apps; only the admin can raise it. */
export const CHATGPT_WORKSPACE_USAGE_LIMIT_CODE =
  "subscription_sharing_workplace_individual_usage_limit_exceeded";
/** OpenAI's partner guidelines fix this wording; the user sends it to their admin themselves. */
export const CHATGPT_WORKSPACE_ADMIN_REQUEST =
  "I've reached the limit for using my ChatGPT plan in X Code. Could you increase our workspace's usage limits so I can continue?\n\nGo to admin.openai.com → Workspace → Usage limits. Thank you!";

export function usesChatGptSharing(harness: ServerHarness | null | undefined): boolean {
  return harness?.auth.status === "authenticated" && harness.auth.subscriptionSharing === true;
}

export const CURSOR_USAGE_WINDOWS = [
  {
    id: "totalPercentUsed",
    label: "Overall",
    description: "All usage on your plan this billing cycle.",
  },
  {
    id: "autoPercentUsed",
    label: "Cursor Models",
    description: "Grok, Composer, and Auto use this allowance.",
  },
  {
    id: "apiPercentUsed",
    label: "Other Models",
    description: "Usage allowance for third-party models such as Claude, GPT, and Gemini.",
  },
] as const;

export function cursorUsageWindowDetails(id: string, pool: LimitPool) {
  const details = CURSOR_USAGE_WINDOWS.find((window) => window.id === id);
  return details &&
    ((pool.windows.length === 1 && id === "totalPercentUsed") || hasDuplicateCursorTotal(pool))
    ? { ...details, label: null, description: undefined }
    : details;
}

function cursorUsageWindowRank(id: string): number {
  const rank = CURSOR_USAGE_WINDOWS.findIndex((window) => window.id === id);
  return rank < 0 ? CURSOR_USAGE_WINDOWS.length : rank;
}

function harnessesWithLimits(harnesses: readonly ServerHarness[]): readonly ServerHarness[] {
  return harnesses.filter(
    (harness) =>
      harness.enabled &&
      harness.installed &&
      isHarnessAvailable(harness) &&
      harness.usageLimits !== undefined,
  );
}

export type LimitPresentations = ReadonlyMap<
  EnvironmentId,
  {
    readonly entry: { readonly target: { readonly label: string } };
    readonly serverConfig: {
      readonly harnesses: readonly ServerHarness[];
      readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
    } | null;
  }
>;

export function collectExternalUsageLinks(
  presentations: LimitPresentations,
  accountLabel = (harness: string, environment: string) => `${harness} on ${environment}`,
) {
  const links = new Map<
    string,
    {
      readonly label: string;
      readonly url: string;
      readonly driver: ServerHarness["driver"];
      readonly message: string | undefined;
      readonly accounts: readonly string[];
    }
  >();
  for (const presentation of presentations.values()) {
    for (const harness of harnessesWithLimits(presentation.serverConfig?.harnesses ?? [])) {
      const external = harness.usageLimits?.externalUsage;
      if (external && harness.auth.status !== "unauthenticated") {
        const account = accountLabel(
          harness.displayName ?? harness.instanceId,
          presentation.entry.target.label,
        );
        const key = `${harness.driver}\0${external.url}`;
        const existing = links.get(key);
        links.set(key, {
          ...external,
          driver: harness.driver,
          message: existing?.message ?? harness.usageLimits?.unavailable?.message,
          accounts: [...new Set([...(existing?.accounts ?? []), account])],
        });
      }
    }
  }
  return [...links.values()];
}

function accountKey(
  driver: ServerHarness["driver"],
  email: string | undefined,
  limits?: ServerHarnessUsageLimits,
): string | null {
  const normalizedEmail = email?.trim().toLowerCase();
  if (normalizedEmail) return `${driver}:${normalizedEmail}`;
  return limits?.credentialFingerprint
    ? `${driver}:credential:${limits.credentialFingerprint}`
    : null;
}

interface AccountReport {
  readonly driver: ServerHarness["driver"];
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly usageLimits?: ServerHarnessUsageLimits | undefined;
}

const nativeReport = (harness: ServerHarness): AccountReport => ({
  driver: harness.driver,
  email: harness.auth.email,
  workspaceId: harness.auth.workspaceId,
  usageLimits: harness.usageLimits,
});

// Include every enabled login, even unreadable workspaces.
function accountKeyResolver(reports: Iterable<AccountReport>) {
  const workspaces = new Map<string, Set<string>>();
  for (const report of reports) {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (key && report.workspaceId) {
      workspaces.set(key, (workspaces.get(key) ?? new Set()).add(report.workspaceId));
    }
  }
  return (report: AccountReport): string | null => {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (!key) return null;
    if (report.workspaceId) return `${key}:${report.workspaceId}`;
    const known = workspaces.get(key);
    if (!known) return key;
    return known.size === 1 ? `${key}:${[...known][0]}` : null;
  };
}

const hubAccountName = (account: { readonly id: string }) => account.id.replace(/\.json$/i, "");

function limitAccountKeyResolver(presentations: LimitPresentations) {
  return accountKeyResolver(
    [...presentations.values()].flatMap((presentation) => [
      ...(presentation.serverConfig?.harnesses ?? [])
        .filter((harness) => harness.enabled)
        .map(nativeReport),
      ...(presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) => source.accounts),
    ]),
  );
}

const nativeRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  harness: ServerHarness,
) => resolveKey(nativeReport(harness)) ?? `${environmentId}:${harness.instanceId}`;

const hubRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  source: UsageLimitSourceSnapshot,
  account: UsageLimitSourceAccount,
) =>
  resolveKey(account) ??
  `${hubIdentity(environmentId, source)}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;

/** The harness instance each hub account is the same login as, matched like the Usage page's merged rows. */
export function hubAccountHarnesses(
  harnesses: readonly ServerHarness[],
  sources: UsageLimitSourceSnapshots,
): ReadonlyMap<UsageLimitSourceAccount, HarnessInstanceId> {
  const enabled = harnesses.filter((harness) => harness.enabled);
  const hubAccounts = sources.flatMap((source) => source.accounts);
  const resolveKey = accountKeyResolver([...enabled.map(nativeReport), ...hubAccounts]);
  const byKey = new Map<string, HarnessInstanceId>();
  for (const harness of enabled) {
    const key = resolveKey(nativeReport(harness));
    if (key !== null && !byKey.has(key)) byKey.set(key, harness.instanceId);
  }
  const matches = new Map<UsageLimitSourceAccount, HarnessInstanceId>();
  for (const account of hubAccounts) {
    const key = resolveKey(account);
    const instanceId = key === null ? undefined : byKey.get(key);
    if (instanceId !== undefined) matches.set(account, instanceId);
  }
  return matches;
}

// Source ids are environment-local, so only a remote endpoint names the same hub across environments.
function hubIdentity(environmentId: EnvironmentId, source: UsageLimitSourceSnapshot): string {
  // The server supplies canonical endpoints; native URL polyfills can misparse IPv6 hosts.
  const endpoint = source.endpoint;
  const host = endpoint?.match(/^https?:\/\/(\[[\da-f:.]+\]|[^:/?#@]+)(?::\d+)?(?:\/|$)/)?.[1];
  const local =
    !host ||
    isLocalLoopbackHost(host) ||
    isWildcardHost(host) ||
    // Each machine resolves these to itself too; shared host classification leaves them out.
    /\.localhost\.*$|^\[::ffff:(?:127\.|7f[\da-f]{2}:)/i.test(host);
  return endpoint && !local ? endpoint : `${environmentId}:${source.id}`;
}

export interface LimitAccount {
  readonly key: string;
  readonly driver: ServerHarness["driver"];
  readonly displayName: string | null;
  /** The instance `displayName` came from; merged reports can span several. Absent for hub names. */
  readonly namedBy?:
    | { readonly environmentId: EnvironmentId; readonly instanceId: HarnessInstanceId }
    | undefined;
  readonly email: string | undefined;
  readonly plan: string | undefined;
  readonly accentColor: string | undefined;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly sourceLabel: string | null;
  readonly redeem: {
    readonly environmentId: EnvironmentId;
    readonly input: HarnessConsumeResetCreditInput;
  } | null;
  readonly limits: ServerHarnessUsageLimits;
}

/** Quota accounts an HTTP or command source binds to this harness instance, as rows. */
export function resolveThreadQuotas(
  harnessInstanceId: HarnessInstanceId | null,
  sources: UsageLimitSourceSnapshots,
) {
  const bound =
    harnessInstanceId === null
      ? []
      : sources.flatMap((source) =>
          (source.quotaAccounts ?? [])
            .filter((account) => account.harnessInstanceId === harnessInstanceId)
            .map((account) => ({ source, account })),
        );
  return {
    windows: bound.flatMap(({ source, account }) =>
      quotaAccountReadings(account).windows.map((window) => ({
        key: JSON.stringify([source.id, account.id, window.id]),
        accountLabel: account.label,
        window,
      })),
    ),
    meters: bound.flatMap(({ source, account }) =>
      quotaAccountReadings(account).meters.map((meter) => ({
        key: JSON.stringify([source.id, account.id, meter.type, meter.id]),
        accountLabel: account.label,
        meter,
      })),
    ),
  };
}
export type ThreadQuotas = ReturnType<typeof resolveThreadQuotas>;

export function collectHttpQuotaSources(presentations: Parameters<typeof collectLimitAccounts>[0]) {
  const sources = new Map<
    string,
    { source: UsageLimitSourceSnapshot; environmentLabels: Set<string> }
  >();
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (!source.quotaAccounts?.length) continue;
      const key = hubIdentity(environmentId, source);
      const seen = sources.get(key);
      const environmentLabels = seen?.environmentLabels ?? new Set<string>();
      environmentLabels.add(presentation.entry.target.label);
      const freshest =
        seen && Date.parse(seen.source.checkedAt) >= Date.parse(source.checkedAt)
          ? seen.source
          : source;
      sources.set(key, { source: freshest, environmentLabels });
    }
  }
  return [...sources].map(([key, { source, environmentLabels }]) => ({
    ...source,
    key,
    label:
      presentations.size > 1 && environmentLabels.size === 1
        ? `${[...environmentLabels][0]} · ${source.label}`
        : source.label,
  }));
}

export function collectLimitAccounts(presentations: LimitPresentations): readonly LimitAccount[] {
  const accounts = new Map<string, LimitAccount>();
  const creditSources = new Map<string, LimitAccount>();
  const hubRedeems = new Map<string, LimitAccount>();
  const planSources = new Map<string, LimitAccount>();
  const merge = (key: string, next: LimitAccount) => {
    // Prefer hub redemption to clear its routing cooldown too; displayed balance still follows the freshest read.
    const previousHub = hubRedeems.get(key);
    if (
      next.redeem &&
      "sourceId" in next.redeem.input &&
      (!previousHub || Date.parse(next.limits.checkedAt) > Date.parse(previousHub.limits.checkedAt))
    ) {
      hubRedeems.set(key, next);
    }
    const previousCredit = creditSources.get(key);
    if (
      next.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
    ) {
      creditSources.set(key, next);
    }
    const previousPlan = planSources.get(key);
    if (
      next.plan &&
      (!previousPlan ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousPlan.limits.checkedAt))
    ) {
      planSources.set(key, next);
    }
    const previous = accounts.get(key);
    if (!previous) {
      accounts.set(key, next);
      return;
    }
    const fresher = Date.parse(next.limits.checkedAt) > Date.parse(previous.limits.checkedAt);
    const environments = [
      ...previous.environments,
      ...next.environments.filter(
        (candidate) =>
          !previous.environments.some((seen) => seen.environmentId === candidate.environmentId),
      ),
    ];
    const winner = fresher ? next : previous;
    const creditSource = creditSources.get(key);
    // A hub e-mail names the account better than the driver's default instance name.
    const hubEmail = [previous, next].some(
      (account) => account.environments.length === 0 && account.email,
    );
    const isDriverName = (name: string | null) =>
      name?.toLowerCase() === HARNESS_DISPLAY_NAMES[previous.driver]?.toLowerCase();
    const { displayName, namedBy } =
      [previous, next].find(
        (account) => account.displayName && !isDriverName(account.displayName),
      ) ?? (previous.displayName === null ? next : previous);
    accounts.set(key, {
      ...previous,
      displayName: hubEmail && isDriverName(displayName) ? null : displayName,
      namedBy,
      plan: planSources.get(key)?.plan ?? previous.plan ?? next.plan,
      accentColor: previous.accentColor ?? next.accentColor,
      environments,
      sourceLabel: environments.length > 0 ? null : (previous.sourceLabel ?? next.sourceLabel),
      redeem:
        hubRedeems.get(key)?.redeem ??
        (creditSource ? creditSource.redeem : (winner.redeem ?? previous.redeem ?? next.redeem)),
      limits: {
        ...winner.limits,
        ...(creditSource?.limits.resetCredits
          ? { resetCredits: creditSource.limits.resetCredits }
          : { resetCredits: undefined }),
      },
    });
  };
  const resolveKey = limitAccountKeyResolver(presentations);
  for (const [environmentId, presentation] of presentations) {
    const label = presentation.entry.target.label;
    for (const harness of harnessesWithLimits(presentation.serverConfig?.harnesses ?? [])) {
      if (!harness.usageLimits || limitsNotice(harness.usageLimits) !== null) continue;
      merge(nativeRowKey(resolveKey, environmentId, harness), {
        key: `${environmentId}:${harness.instanceId}`,
        driver: harness.driver,
        displayName: harness.displayName?.trim() || null,
        namedBy: { environmentId, instanceId: harness.instanceId },
        email: harness.auth.email,
        plan: harness.auth.label,
        accentColor: harness.accentColor,
        environments: [{ environmentId, label }],
        sourceLabel: null,
        redeem: { environmentId, input: { instanceId: harness.instanceId } },
        limits: harness.usageLimits,
      });
    }
  }
  const labelEnvironment = presentations.size > 1;
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      const sourceLabel = labelEnvironment
        ? `${presentation.entry.target.label} · ${source.label}`
        : source.label;
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) !== null) continue;
        const resolved = resolveKey(account);
        // A resolved account already has an identity; its public key must stay distinct from others'.
        const hub = resolved ? `${environmentId}:${source.id}` : hubIdentity(environmentId, source);
        const key = `${hub}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;
        merge(hubRowKey(resolveKey, environmentId, source, account), {
          key,
          driver: account.driver,
          displayName: account.email ? null : hubAccountName(account),
          email: account.email,
          plan: account.plan,
          accentColor: undefined,
          environments: [],
          sourceLabel,
          redeem: account.usageLimits.resetCredits?.nextCreditId
            ? {
                environmentId,
                input: {
                  sourceId: source.id,
                  accountId: account.id,
                  creditId: account.usageLimits.resetCredits.nextCreditId,
                },
              }
            : null,
          limits: account.usageLimits,
        });
      }
    }
  }
  return [...accounts.values()];
}

/** False for universal harnesses (Pi, OpenCode, …) that run on another provider's login. */
export function reportsOwnUsageLimits(harness: ServerHarness): boolean {
  return (
    harness.usageLimits !== undefined && harness.usageLimits.unavailable?.reason !== "unsupported"
  );
}

/** The driver whose plan limits a thread spends: its own, or the one saved for a universal harness. */
export function resolveUsageLimitDriver(input: {
  readonly harness: ServerHarness | undefined;
  readonly mapping: string | undefined;
}): HarnessDriverKind | null {
  if (input.harness && reportsOwnUsageLimits(input.harness)) return input.harness.driver;
  return input.mapping !== undefined && isHarnessDriverKind(input.mapping) ? input.mapping : null;
}

/** The thread's own instance first, so two logins of one driver show the one in use. */
export function findThreadLimitAccount(
  accounts: readonly LimitAccount[],
  input: {
    readonly environmentId: EnvironmentId;
    readonly instanceId: HarnessInstanceId | null;
    readonly driver: HarnessDriverKind | null;
  },
): LimitAccount | null {
  if (input.driver === null) return null;
  const ownKey = input.instanceId === null ? null : `${input.environmentId}:${input.instanceId}`;
  return (
    accounts.find((account) => account.key === ownKey && account.driver === input.driver) ??
    accounts.find((account) => account.driver === input.driver) ??
    null
  );
}

/** Hub accounts whose read failed and that no other report shows as a row, with their names. */
export function unshownFailedHubAccounts(
  presentations: LimitPresentations,
): ReadonlyMap<UsageLimitSourceAccount, string> {
  const resolveKey = limitAccountKeyResolver(presentations);
  const shownRows = new Set<string>();
  for (const [environmentId, presentation] of presentations) {
    for (const harness of harnessesWithLimits(presentation.serverConfig?.harnesses ?? [])) {
      if (harness.usageLimits && limitsNotice(harness.usageLimits) === null) {
        shownRows.add(nativeRowKey(resolveKey, environmentId, harness));
      }
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) === null) {
          shownRows.add(hubRowKey(resolveKey, environmentId, source, account));
        }
      }
    }
  }
  const failed = new Map<UsageLimitSourceAccount, string>();
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (account.usageLimits.unavailable?.reason !== "probeFailed") continue;
        const row = hubRowKey(resolveKey, environmentId, source, account);
        if (shownRows.has(row)) continue;
        shownRows.add(row);
        failed.set(account, account.email ?? hubAccountName(account));
      }
    }
  }
  return failed;
}

export interface LimitPoolMember {
  readonly account: LimitAccount;
  readonly window: UsageWindow;
  readonly refillPercent: number;
}

export interface LimitPoolWindow {
  readonly id: string;
  readonly kind: ServerHarnessUsageWindow["kind"];
  readonly label: string;
  readonly members: readonly LimitPoolMember[];
  readonly columns: ReadonlyArray<
    LimitPoolMember | { readonly account: LimitAccount; readonly window: null }
  >;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly pace: LimitPace | null;
  readonly paceRemainingPercent: number | null;
  readonly resets: ReadonlyArray<{
    readonly member: LimitPoolMember;
    readonly at: number;
    readonly restoresPercent: number;
  }>;
}

export interface LimitPool {
  readonly driver: ServerHarness["driver"];
  readonly accounts: readonly LimitAccount[];
  readonly windows: readonly LimitPoolWindow[];
}

function hasDuplicateCursorTotal(pool: LimitPool): boolean {
  if (pool.windows.length !== 2) return false;
  const total = pool.windows.find((window) => window.id === "totalPercentUsed");
  const auto = pool.windows.find((window) => window.id === "autoPercentUsed");
  return (
    total !== undefined &&
    auto !== undefined &&
    total.members.length === auto.members.length &&
    total.members.every(({ account, window }) =>
      usageWindows(account.limits).some(
        (candidate) =>
          candidate.id === auto.id &&
          candidate.kind === auto.kind &&
          candidate.usedPercent === window.usedPercent &&
          candidate.resetsAt === window.resetsAt,
      ),
    )
  );
}

export function displayLimitWindows(pool: LimitPool) {
  if (pool.driver !== "cursor") return pool.windows;
  const hasAuto = pool.windows.some((window) => window.id === "autoPercentUsed");
  const hasApi = pool.windows.some((window) => window.id === "apiPercentUsed");
  const hideTotal = (hasAuto && hasApi) || hasDuplicateCursorTotal(pool);
  return pool.windows
    .filter((window) => !hideTotal || window.id !== "totalPercentUsed")
    .sort((left, right) => cursorUsageWindowRank(left.id) - cursorUsageWindowRank(right.id));
}

const WINDOW_KIND_ORDER: Record<ServerHarnessUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

function antigravityWindowGroup(window: Pick<ServerHarnessUsageWindow, "id" | "label">): {
  readonly rank: number;
  readonly key: string;
} {
  // Older servers separate the family with a dot. The primary family now omits its name.
  const label = window.label.trim().toLowerCase();
  const labelGroup = label.match(/^(.+?)(?: · .+| session| weekly)$/)?.[1]?.trim();
  const idPrefix = window.id.match(/^(.+)-[^-]+$/)?.[1]?.toLowerCase();
  const key =
    idPrefix ?? (labelGroup !== "antigravity" ? labelGroup : null) ?? window.id.toLowerCase();
  if (
    idPrefix === "gemini" ||
    idPrefix?.startsWith("gemini-") ||
    label === "session" ||
    label === "weekly" ||
    label.startsWith("gemini ") ||
    labelGroup?.startsWith("gemini")
  ) {
    return { rank: 0, key: idPrefix ?? "gemini" };
  }
  if (
    idPrefix === "3p" ||
    idPrefix?.startsWith("3p-") ||
    label.startsWith("claude and gpt ") ||
    labelGroup?.includes("claude") ||
    labelGroup?.includes("gpt")
  ) {
    return { rank: 1, key: idPrefix ?? "3p" };
  }
  return { rank: 2, key };
}

function compareUsageWindows(
  driver: ServerHarness["driver"] | undefined,
  left: Pick<ServerHarnessUsageWindow, "id" | "kind" | "label">,
  right: Pick<ServerHarnessUsageWindow, "id" | "kind" | "label">,
): number {
  if (driver === "antigravity") {
    const leftGroup = antigravityWindowGroup(left);
    const rightGroup = antigravityWindowGroup(right);
    return (
      leftGroup.rank - rightGroup.rank ||
      leftGroup.key.localeCompare(rightGroup.key) ||
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id)
    );
  }
  return WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind];
}

export function sortUsageWindows<T extends Pick<ServerHarnessUsageWindow, "id" | "kind" | "label">>(
  driver: ServerHarness["driver"] | undefined,
  windows: readonly T[],
): readonly T[] {
  if (driver !== "antigravity" || windows.length < 2) return windows;
  return [...windows].sort((left, right) => compareUsageWindows(driver, left, right));
}

function withOrderedWindows(
  driver: ServerHarness["driver"],
  limits: ServerHarnessUsageLimits,
): ServerHarnessUsageLimits {
  const windows = sortUsageWindows(driver, limits.windows);
  return windows === limits.windows ? limits : { ...limits, windows };
}

export function collectLimitPools(
  accounts: readonly LimitAccount[],
  now: number,
): readonly LimitPool[] {
  const byDriver = new Map<ServerHarness["driver"], LimitAccount[]>();
  for (const account of accounts) {
    const list = byDriver.get(account.driver);
    if (list) list.push(account);
    else byDriver.set(account.driver, [account]);
  }
  return [...byDriver].map(([driver, members]) => {
    const orderWindow = members
      .flatMap((account) => usageWindows(account.limits))
      .sort((left, right) => compareUsageWindows(driver, left, right))[0];
    const orderReset = (account: LimitAccount) => {
      const window = usageWindows(account.limits).find(
        (window) => orderWindow && poolKey(driver, window) === poolKey(driver, orderWindow),
      );
      return (
        (window ? resetMillis(poolMember(account, window, now).window) : null) ??
        Number.POSITIVE_INFINITY
      );
    };
    const sorted = [...members].sort(
      (left, right) =>
        orderReset(left) - orderReset(right) ||
        accountSortName(left).localeCompare(accountSortName(right)) ||
        left.key.localeCompare(right.key),
    );
    return { driver, accounts: sorted, windows: poolWindows(sorted, now) };
  });
}

function accountSortName(account: LimitAccount): string {
  return (account.displayName ?? account.email ?? account.key).toLowerCase();
}

const CODEX_PLAN_CAPACITY: Record<string, number> = {
  "ChatGPT Plus Subscription": 1,
  "ChatGPT Pro 100 Subscription": 5,
  "ChatGPT Pro 200 Subscription": 20,
};
// Claude's published plan multipliers describe the session allowance only.
const CLAUDE_SESSION_CAPACITY: Record<string, number> = { Pro: 1, Max: 5, Ultra: 20 };

function planCapacity(account: LimitAccount, kind: ServerHarnessUsageWindow["kind"]) {
  if (!account.plan) return undefined;
  if (account.driver === "codex" && (kind === "session" || kind === "weekly")) {
    return CODEX_PLAN_CAPACITY[account.plan];
  }
  if (account.driver === "claudeAgent" && kind === "session") {
    return CLAUDE_SESSION_CAPACITY[account.plan];
  }
  return undefined;
}

// Codex primary/secondary ids name slots; its individual credit cap is a separate allowance.
function poolKey(driver: ServerHarness["driver"], window: ServerHarnessUsageWindow): string {
  return driver === "codex" && window.id !== "individual"
    ? window.kind
    : `${window.kind}:${window.id}`;
}

function poolMember(account: LimitAccount, reported: UsageWindow, now: number) {
  const spentWeekly =
    reported.kind === "session"
      ? usageWindows(account.limits).find(
          (window) =>
            window.usedPercent >= 100 &&
            (account.driver === "claudeAgent"
              ? window.id === "seven_day"
              : account.driver === "codex" && window.kind === "weekly"),
        )
      : undefined;
  if (!spentWeekly) return { account, window: reported, refillPercent: reported.usedPercent };

  const weeklyReset = resetMillis(spentWeekly);
  const sessionReset = resetMillis(reported);
  const cutoff = Math.max(now, Date.parse(account.limits.checkedAt));
  let resetsAt: string | undefined;
  let refillPercent = 0;
  // A stale or missing clock cannot tell us when blocked quota becomes usable.
  if (
    weeklyReset !== null &&
    sessionReset !== null &&
    weeklyReset > cutoff &&
    sessionReset > cutoff
  ) {
    if (sessionReset <= weeklyReset) {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100;
    } else if (reported.usedPercent >= 100) {
      resetsAt = reported.resetsAt;
      refillPercent = 100;
    } else {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100 - Math.max(0, Math.min(100, reported.usedPercent));
    }
  }
  return {
    account,
    // Suppression is not session spending, so it has no session pace clock.
    window: { ...reported, usedPercent: 100, resetsAt, windowDurationMins: undefined },
    refillPercent,
  };
}

/** Neumaier compensated summation. */
function compensatedSum(values: readonly number[]): number {
  let sum = 0;
  let correction = 0;
  for (const value of values) {
    const next = sum + value;
    correction += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
    sum = next;
  }
  return sum + correction;
}

function poolWindows(accounts: readonly LimitAccount[], now: number): readonly LimitPoolWindow[] {
  const byKey = new Map<string, LimitPoolMember[]>();
  for (const account of accounts) {
    for (const reported of usageWindows(account.limits)) {
      const member = poolMember(account, reported, now);
      const { window } = member;
      const pooled = poolKey(account.driver, window);
      const key = byKey.get(pooled)?.some((member) => member.account === account)
        ? `${window.kind}:${window.id}`
        : pooled;
      const list = byKey.get(key);
      if (list) list.push(member);
      else byKey.set(key, [member]);
    }
  }
  const pools = [...byKey].map(([key, members]): LimitPoolWindow => {
    const memberByAccount = new Map(members.map((member) => [member.account.key, member]));
    const first = members[0]!.window;
    const id = members[0]!.account.driver === "codex" ? key : first.id;
    // One unknown plan makes the pool incomparable by plan, so every member then counts once.
    const capacities = members.map((m) => planCapacity(m.account, first.kind));
    const weights = capacities.every((capacity) => capacity !== undefined)
      ? capacities
      : members.map(() => 1);
    const weightOf = new Map(members.map((m, index) => [m, weights[index]!]));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    // Sum in value order so reset order cannot change the rounded result.
    const usedPercent =
      compensatedSum(
        members.map((m) => m.window.usedPercent * weightOf.get(m)!).sort((a, b) => a - b),
      ) / totalWeight;
    // Judge pace only for windows with reset clocks; others add spend without elapsed time.
    const timed = members.flatMap((m) => {
      const share = elapsedShare(m.window, now);
      return share === null
        ? []
        : [{ used: m.window.usedPercent, elapsed: share, weight: weightOf.get(m)! }];
    });
    const timedWeight = timed.reduce((sum, t) => sum + t.weight, 0);
    const timedUsed = timed.reduce((sum, t) => sum + t.used * t.weight, 0) / timedWeight;
    const meanElapsed =
      timed.length > 0
        ? timed.reduce((sum, t) => sum + t.elapsed * t.weight, 0) / timedWeight
        : null;
    const resets = members
      .flatMap((member) => {
        const at = resetMillis(member.window);
        return at === null
          ? []
          : [
              {
                member,
                at,
                restoresPercent: Math.round(
                  (member.refillPercent * weightOf.get(member)!) / totalWeight,
                ),
              },
            ];
      })
      .sort((left, right) => left.at - right.at);
    const clampedUsed = Math.max(0, Math.min(100, usedPercent));
    return {
      id,
      kind: first.kind,
      label: first.label,
      members,
      columns: accounts.map(
        (account) => memberByAccount.get(account.key) ?? { account, window: null },
      ),
      usedPercent: Math.round(clampedUsed),
      remainingPercent: Math.round(100 - clampedUsed),
      pace: meanElapsed === null ? null : paceOfShares(timedUsed, meanElapsed),
      paceRemainingPercent: meanElapsed === null ? null : Math.round((1 - meanElapsed) * 100),
      resets,
    };
  });
  const driver = accounts[0]?.driver;
  return pools.sort((left, right) => compareUsageWindows(driver, left, right));
}

const DEFAULT_LIMIT_NOTICE_COPY = {
  needsUsageAccess: () => "Allow usage access to show this agent's limits.",
  unsupported: () => "This account has no subscription limits.",
  probeFailed: () => "Could not read limits.",
  noLimitsReported: () => "No limits reported.",
  unreadProviders: (source: string, providers: string) =>
    `${source}: No Codex, Claude, or Grok accounts. Skipped ${providers}.`,
  noAccountsReported: (source: string) => `${source}: No accounts reported.`,
};

type LimitNoticeCopy = typeof DEFAULT_LIMIT_NOTICE_COPY;

export function limitsNotice(
  limits: ServerHarnessUsageLimits,
  copy: LimitNoticeCopy = DEFAULT_LIMIT_NOTICE_COPY,
): string | null {
  if (limits.needsUsageAccess) {
    return copy.needsUsageAccess();
  }
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? copy.unsupported();
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? copy.probeFailed();
  }
  return hasUsageReadings(limits) ? null : copy.noLimitsReported();
}

export function collectLimitNotices(
  presentations: LimitPresentations,
  copy: LimitNoticeCopy = DEFAULT_LIMIT_NOTICE_COPY,
): readonly string[] {
  const label = (environmentLabel: string, subject: string) =>
    presentations.size > 1 ? `${environmentLabel} · ${subject}` : subject;
  const notices = new Set<string>();
  // A failed hub read needs no notice when another report already shows the account's row.
  const failedAccounts = unshownFailedHubAccounts(presentations);
  for (const presentation of presentations.values()) {
    const environmentLabel = presentation.entry.target.label;
    for (const harness of harnessesWithLimits(presentation.serverConfig?.harnesses ?? [])) {
      const limits = harness.usageLimits;
      // A bare unsupported means the account has no limits; an external usage link shows its message.
      if (
        limits?.unavailable?.reason === "unsupported" &&
        (!limits.unavailable.message ||
          (limits.externalUsage && harness.auth.status !== "unauthenticated"))
      ) {
        continue;
      }
      const notice = limits ? limitsNotice(limits, copy) : null;
      const name = harness.displayName?.trim() || String(harness.driver);
      if (notice) notices.add(`${label(environmentLabel, name)}: ${notice}`);
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.error) {
        notices.add(`${label(environmentLabel, source.label)}: ${source.error}`);
      } else if (source.accounts.length === 0 && source.unreadProviders?.length) {
        notices.add(
          copy.unreadProviders(
            label(environmentLabel, source.label),
            source.unreadProviders.join(", "),
          ),
        );
      } else if (
        (source.kind === "cliproxy"
          ? source.accounts.length
          : (source.quotaAccounts?.length ?? 0)) === 0
      ) {
        notices.add(copy.noAccountsReported(label(environmentLabel, source.label)));
      }
      for (const account of source.accounts) {
        const name = failedAccounts.get(account);
        if (name === undefined) continue;
        const notice = limitsNotice(account.usageLimits, copy);
        notices.add(`${label(environmentLabel, source.label)} · ${name}: ${notice}`);
      }
    }
  }
  return [...notices];
}

export function remainingPercent(window: ServerHarnessUsageWindow): number {
  return Math.round(100 - Math.max(0, Math.min(100, window.usedPercent)));
}

export function usageLimitDisplayPercent(remaining: number, showUsed: boolean): number {
  return showUsed ? 100 - remaining : remaining;
}

function resetMillis(window: ServerHarnessUsageWindow): number | null {
  if (window.resetsAt === undefined) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) ? at : null;
}

export function elapsedShare(window: ServerHarnessUsageWindow, now: number): number | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null || window.windowDurationMins === undefined) return null;
  const length = window.windowDurationMins * MINUTE;
  if (length <= 0) return null;
  return Math.max(0, Math.min(1, (length - (resetsAt - now)) / length));
}

// The remaining view places even pace at time remaining.
export function paceRemainingPercent(window: ServerHarnessUsageWindow, now: number): number | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : Math.round((1 - elapsed) * 100);
}

export type LimitPace = "ahead" | "on" | "under";

export function paceOf(window: ServerHarnessUsageWindow, now: number): LimitPace | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : paceOfShares(window.usedPercent, elapsed);
}

function paceOfShares(usedPercent: number, elapsed: number): LimitPace {
  const gap = usedPercent - elapsed * 100;
  if (gap > 5) return "ahead";
  if (gap < -5) return "under";
  return "on";
}

/** One redeemable reset as clients offer it; `input` already names the chosen credit. */
export interface ResetCreditChoice {
  readonly key: string;
  readonly summary: string;
  readonly actionLabel: string;
  readonly confirmDescription: string;
  readonly availableCount: number;
  readonly input: HarnessConsumeResetCreditInput;
}

export type ResetCountdown =
  | { readonly kind: "now" }
  | { readonly kind: "momentarily" }
  | { readonly kind: "in"; readonly ms: number };

export function resetCountdown(
  window: ServerHarnessUsageWindow,
  now: number,
): ResetCountdown | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null) return null;
  if (resetsAt <= now) return { kind: "now" };
  if (resetsAt - now < MINUTE) return { kind: "momentarily" };
  return { kind: "in", ms: resetsAt - now };
}

export const USAGE_LIMITS_COMMAND = {
  name: "usage-limits",
  description: "Show this provider's usage limits",
} satisfies ServerHarnessSlashCommand;

export function isUsageLimitsCommand(prompt: string): boolean {
  return prompt.trim().toLowerCase() === "/usage-limits";
}

// A hub that could not be read may route any driver. An HTTP quota source never lists accounts
// here, so its failure says nothing about which providers have limits.
const unreadableHub = (source: UsageLimitSourceSnapshots[number]) =>
  source.kind === "cliproxy" && source.error !== undefined && source.accounts.length === 0;

export function hasHarnessUsageLimits(
  driver: ServerHarness["driver"],
  harnesses: readonly ServerHarness[],
  sources: UsageLimitSourceSnapshots,
): boolean {
  return (
    harnessesWithLimits(harnesses).some((harness) => harness.driver === driver) ||
    sources.some(
      (source) =>
        source.accounts.some((account) => account.driver === driver) || unreadableHub(source),
    )
  );
}

export function sameUsageLimitCommandCoverage(
  previous: UsageLimitSourceSnapshots,
  next: UsageLimitSourceSnapshots,
): boolean {
  const coverage = (sources: UsageLimitSourceSnapshots) =>
    new Set(
      sources.flatMap((source) =>
        unreadableHub(source) ? ["*"] : source.accounts.map((account) => String(account.driver)),
      ),
    );
  const before = coverage(previous);
  const after = coverage(next);
  return before.size === after.size && [...before].every((driver) => after.has(driver));
}

/** Advertise on workspace catalogs too, which replace the global command list. */
export function withUsageLimitsCommands(
  harnesses: readonly ServerHarness[],
  sources: UsageLimitSourceSnapshots,
): ServerHarness[] {
  const supportedDrivers = new Set([
    ...harnessesWithLimits(harnesses).map((harness) => harness.driver),
    ...sources.flatMap((source) => source.accounts.map((account) => account.driver)),
  ]);
  const unreadableSource = sources.some(unreadableHub);
  return harnesses.map((harness) => {
    if (!unreadableSource && !supportedDrivers.has(harness.driver)) return harness;
    const commands = (items: readonly ServerHarnessSlashCommand[]) => [
      ...items.filter((command) => command.name !== USAGE_LIMITS_COMMAND.name),
      USAGE_LIMITS_COMMAND,
    ];
    return {
      ...harness,
      slashCommands: commands(harness.slashCommands),
      ...(harness.workspaceSnapshots
        ? {
            workspaceSnapshots: harness.workspaceSnapshots.map((snapshot) => ({
              ...snapshot,
              slashCommands: commands(snapshot.slashCommands),
            })),
          }
        : {}),
    };
  });
}

/** The hubs an instance sends its requests through: those whose address is its endpoint. */
export function instanceHubs(
  harness: ServerHarness,
  sources: UsageLimitSourceSnapshots,
): UsageLimitSourceSnapshots {
  const endpoint = harness.auth.endpoint;
  return endpoint === undefined ? [] : sources.filter((source) => source.origin === endpoint);
}

/** The hub accounts that serve a model: those that list it, else every account of the driver. */
export function hubRoutes(
  sources: UsageLimitSourceSnapshots,
  driver: ServerHarness["driver"],
  model: string | null,
): (account: UsageLimitSourceAccount) => boolean {
  // Claude Code's 1M-context suffix is not part of the model id a hub routes.
  const full = model?.replace(/\[1m\]$/i, "");
  // The hub routes a thinking suffix such as "gpt-5.2(high)" by its base model when one lists it.
  const base = full?.replace(/\([^)]*\)$/, "");
  const lists = (id: string | undefined) =>
    sources.some((source) => source.accounts.some((account) => account.models?.includes(id ?? "")));
  const slug = lists(base) ? base : full;
  const listed = (account: UsageLimitSourceAccount) =>
    slug !== undefined && account.models?.includes(slug) === true;
  const serving = new Set(
    sources.flatMap((source) => source.accounts.filter(listed).map((account) => account.driver)),
  );
  // Model ids such as "opus" are aliases no hub lists, so no listing falls back to the driver.
  if (serving.size === 0)
    return (account) => account.driver === driver && account.models?.length !== 0;
  // An account whose model list was unreadable may serve the model too.
  return (account) =>
    account.models ? listed(account) : serving.has(account.driver) || account.driver === driver;
}

export function collectHarnessUsageLimits(
  instanceId: HarnessInstanceId,
  harnesses: readonly ServerHarness[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  model: string | null = null,
): UsageLimitsReport | null {
  const selected = harnesses.find((harness) => harness.instanceId === instanceId);
  if (!selected) return null;
  // Only an instance sent to a hub is known to reach the accounts that hub routes its model to.
  const hubs = instanceHubs(selected, sources);
  const routes =
    hubs.length > 0
      ? hubRoutes(hubs, selected.driver, model)
      : (account: UsageLimitSourceAccount) => account.driver === selected.driver;
  const shownHubs = hubs.length > 0 ? hubs : sources;
  const drivers = new Set(
    shownHubs.flatMap((source) => source.accounts.filter(routes).map((account) => account.driver)),
  );
  if (drivers.size === 0) drivers.add(selected.driver);
  if (![...drivers].some((driver) => hasHarnessUsageLimits(driver, harnesses, sources))) {
    return null;
  }
  const resolveKey = accountKeyResolver([
    ...harnesses.filter((harness) => harness.enabled).map(nativeReport),
    ...sources.flatMap((source) => source.accounts),
  ]);
  // Behind a hub, a local login counts only when it is one of the accounts the hub routes to.
  const routedKeys =
    hubs.length > 0
      ? new Set(hubs.flatMap((source) => source.accounts.filter(routes).map(resolveKey)))
      : null;
  type NativeSnapshot = { harness: ServerHarness; limits: ServerHarnessUsageLimits };
  const nativeByAccount = new Map<
    string,
    { usage: NativeSnapshot; credits: NativeSnapshot | null }
  >();
  for (const harness of harnessesWithLimits(harnesses)) {
    if (!drivers.has(harness.driver) || !harness.usageLimits) continue;
    const accountKey = resolveKey(nativeReport(harness));
    if (routedKeys && (accountKey === null || !routedKeys.has(accountKey))) continue;
    const snapshot = { harness, limits: harness.usageLimits };
    const key = accountKey ?? `instance:${harness.instanceId}`;
    const previous = nativeByAccount.get(key);
    const previousUsable = previous ? limitsNotice(previous.usage.limits) === null : false;
    const usable = limitsNotice(snapshot.limits) === null;
    const harnessWins =
      !previous ||
      (usable && !previousUsable) ||
      (usable === previousUsable &&
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previous.usage.limits.checkedAt));
    const previousCredit = previous?.credits;
    const credits =
      snapshot.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
        ? snapshot
        : (previousCredit ?? null);
    nativeByAccount.set(key, {
      usage: harnessWins ? snapshot : previous.usage,
      credits,
    });
  }
  const native = [...nativeByAccount.values()];
  const nativeAccountKeys = new Set(
    native.flatMap(({ usage: { harness, limits } }) => {
      const key = resolveKey(nativeReport(harness));
      return key && hasUsageReadings(limits) && !limits.unavailable ? [key] : [];
    }),
  );
  const accounts: Array<UsageLimitsReport["accounts"][number]> = [];
  const notices: string[] = [];
  for (const {
    usage: { harness, limits },
    credits,
  } of native) {
    const key = resolveKey(nativeReport(harness));
    // Only a hub this instance reaches may redeem a credit for its thread.
    const hubCredits = shownHubs
      .flatMap((source) => source.accounts.map((account) => ({ source, account })))
      .filter(
        ({ account }) =>
          key !== null &&
          resolveKey(account) === key &&
          account.usageLimits.resetCredits &&
          !limitsNotice(account.usageLimits),
      )
      .sort(
        (a, b) =>
          Date.parse(b.account.usageLimits.checkedAt) - Date.parse(a.account.usageLimits.checkedAt),
      )[0];
    const hubCreditId = hubCredits?.account.usageLimits.resetCredits?.nextCreditId;
    const showHubCredits =
      hubCredits &&
      (!credits ||
        Date.parse(hubCredits.account.usageLimits.checkedAt) >
          Date.parse(credits.limits.checkedAt));
    const shownCredits = showHubCredits
      ? hubCredits.account.usageLimits.resetCredits
      : credits?.limits.resetCredits;
    const orderedLimits = withOrderedWindows(harness.driver, limits);
    accounts.push({
      id: harness.instanceId,
      driver: harness.driver,
      label: `${harness.displayName?.trim() || String(harness.driver)} [${harness.instanceId}]`,
      ...(harness.auth.label ? { plan: harness.auth.label } : {}),
      instanceId: harness.instanceId,
      resetCreditInput:
        hubCreditId && hubCredits
          ? {
              sourceId: hubCredits.source.id,
              accountId: hubCredits.account.id,
              creditId: hubCreditId,
            }
          : { instanceId: credits?.harness.instanceId ?? harness.instanceId },
      ...(harness.displayName ? { displayName: harness.displayName } : {}),
      ...(harness.accentColor ? { accentColor: harness.accentColor } : {}),
      ...(harness.auth.email ? { email: harness.auth.email } : {}),
      limits: shownCredits ? { ...orderedLimits, resetCredits: shownCredits } : orderedLimits,
    });
  }
  for (const source of shownHubs) {
    const matching = source.accounts.filter(routes);
    for (const account of matching) {
      const key = resolveKey(account);
      if (key && nativeAccountKeys.has(key)) continue;
      accounts.push({
        id: `${source.id}:${account.id}`,
        driver: account.driver,
        label: `${source.label} · ${hubAccountName(account)}`,
        sourceLabel: "CLI Proxy",
        ...(account.usageLimits.resetCredits?.nextCreditId
          ? {
              resetCreditInput: {
                sourceId: source.id,
                accountId: account.id,
                creditId: account.usageLimits.resetCredits.nextCreditId,
              },
            }
          : {}),
        ...(account.plan ? { plan: account.plan } : {}),
        ...(account.email ? { email: account.email } : {}),
        limits: withOrderedWindows(account.driver, account.usageLimits),
      });
    }
    if (source.error && (matching.length > 0 || source.accounts.length === 0)) {
      notices.push(`${source.label}: ${source.error}`);
    }
  }
  return { createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)), accounts, notices };
}
