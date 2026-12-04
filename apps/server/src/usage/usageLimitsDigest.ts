import {
  HARNESS_DISPLAY_NAMES,
  isHarnessAvailable,
  type ServerHarness,
  type ServerHarnessUsageLimits,
  type ServerHarnessUsageWindow,
  type UsageLimitSourceSnapshots,
  type UsageMeter,
} from "@xcode/contracts";
import {
  balanceIsLow,
  hasUsageReadings,
  hubAccountHarnesses,
  instanceHubs,
  remainingPercent,
  reportedWindows,
} from "@xcode/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

const MAX_ERROR_LENGTH = 300;

// Plain strings, not literals: a newer linked environment may report kinds this one does not know.
const Window = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  label: Schema.String,
  leftPercent: Schema.Number,
  resetsAt: Schema.optionalKey(Schema.String),
  resetSinceCheck: Schema.optionalKey(Schema.Literal(true)),
  modelIds: Schema.optionalKey(Schema.Array(Schema.String)),
  providerIds: Schema.optionalKey(Schema.Array(Schema.String)),
});

const Meter = Schema.Struct({
  type: Schema.String,
  id: Schema.String,
  label: Schema.String,
  currency: Schema.String,
  amount: Schema.optionalKey(Schema.Number),
  low: Schema.optionalKey(Schema.Literal(true)),
  used: Schema.optionalKey(Schema.Number),
  cap: Schema.optionalKey(Schema.Number),
  remaining: Schema.optionalKey(Schema.Number),
  period: Schema.optionalKey(Schema.String),
  resetsAt: Schema.optionalKey(Schema.String),
});

const Readings = {
  status: Schema.String,
  checkedAt: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  windows: Schema.Array(Window),
  meters: Schema.Array(Meter),
};

export const UsageLimitsDigest = Schema.Struct({
  now: Schema.String,
  harnesses: Schema.Array(
    Schema.Struct({
      harnessInstanceId: Schema.String,
      name: Schema.String,
      driver: Schema.String,
      plan: Schema.optionalKey(Schema.String),
      limitsFrom: Schema.optionalKey(Schema.String),
      hubSourceIds: Schema.optionalKey(Schema.Array(Schema.String)),
      ...Readings,
    }),
  ),
  sources: Schema.Array(
    Schema.Struct({
      sourceId: Schema.String,
      kind: Schema.String,
      label: Schema.String,
      checkedAt: Schema.String,
      error: Schema.optionalKey(Schema.String),
      unreadProviders: Schema.optionalKey(Schema.Array(Schema.String)),
      accounts: Schema.Array(
        Schema.Struct({
          label: Schema.String,
          driver: Schema.optionalKey(Schema.String),
          plan: Schema.optionalKey(Schema.String),
          service: Schema.optionalKey(Schema.String),
          harnessInstanceId: Schema.optionalKey(Schema.String),
          sameAccountAs: Schema.optionalKey(Schema.String),
          ...Readings,
        }),
      ),
    }),
  ),
});
export type UsageLimitsDigest = typeof UsageLimitsDigest.Type;

const capped = (text: string) =>
  text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH - 1)}…` : text;

// stderr can echo tokens or debug noise, and agents can act on neither; they get the exit code.
const sourceError = (error: string) =>
  capped(error.replace(/^(Command exited with code -?\d+):[\s\S]*$/, "$1."));

const SOURCE_KIND_NAMES: Readonly<Record<string, string>> = {
  cliproxy: "CLIProxyAPI",
  http: "HTTP",
  command: "Command",
};

const windowOf = (window: ServerHarnessUsageWindow, now: number) => {
  const resetAt = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
  return {
    id: window.id,
    kind: window.kind,
    label: window.label,
    leftPercent: remainingPercent(window),
    ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
    ...(resetAt < now ? { resetSinceCheck: true as const } : {}),
    ...(window.modelIds ? { modelIds: window.modelIds } : {}),
    ...(window.providerIds ? { providerIds: window.providerIds } : {}),
  };
};

const meterOf = (meter: UsageMeter) => {
  const base = { type: meter.type, id: meter.id, label: meter.label, currency: meter.currency };
  if (meter.type === "balance") {
    return {
      ...base,
      amount: meter.amount,
      ...(balanceIsLow(meter) ? { low: true as const } : {}),
    };
  }
  return {
    ...base,
    used: meter.used,
    cap: meter.cap,
    remaining: Math.max(0, meter.cap - meter.used),
    ...(meter.period === undefined ? {} : { period: meter.period }),
    ...(meter.resetsAt === undefined ? {} : { resetsAt: meter.resetsAt }),
  };
};

const statusOf = (limits: ServerHarnessUsageLimits | undefined) =>
  limits === undefined
    ? "none"
    : limits.needsUsageAccess
      ? "needsUsageAccess"
      : (limits.unavailable?.reason ?? (hasUsageReadings(limits) ? "ok" : "none"));

// Windows as reported: `usageWindows` would repeat periodic spend, which `meters` already carries.
// `reportedWindows` also drops the window copy of a meter kept for older clients.
const readingsOf = (limits: ServerHarnessUsageLimits | undefined, now: number) => {
  const status = statusOf(limits);
  const message = limits?.unavailable?.message;
  const shown = limits !== undefined && status !== "needsUsageAccess" && status !== "unsupported";
  return {
    status,
    ...(limits === undefined ? {} : { checkedAt: limits.checkedAt }),
    ...(message === undefined ? {} : { message: capped(message) }),
    windows: shown ? reportedWindows(limits).map((window) => windowOf(window, now)) : [],
    meters: shown ? (limits.meters ?? []).map(meterOf) : [],
  };
};

/**
 * What an agent may read about remaining usage: no emails, account ids, hosts, URLs or
 * credentials. Sources without a label the user chose are named by kind and position.
 */
export function usageLimitsDigest(input: {
  readonly harnesses: readonly ServerHarness[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly userLabels: Readonly<Record<string, { readonly label?: string | undefined }>>;
  readonly mappings: Readonly<Record<string, string>>;
  readonly now: DateTime.Utc;
}): UsageLimitsDigest {
  const { harnesses, sources, mappings } = input;
  const now = DateTime.toEpochMillis(input.now);
  const sameAccount = hubAccountHarnesses(harnesses, sources);
  const aliases = new Map(sources.map((source, index) => [source.id, `source-${index + 1}`]));
  return {
    now: DateTime.formatIso(input.now),
    harnesses: harnesses
      .filter((harness) => harness.enabled)
      .map((harness) => {
        const hubs = instanceHubs(harness, sources).flatMap(
          (source) => aliases.get(source.id) ?? [],
        );
        const limitsFrom = mappings[harness.instanceId];
        const available = harness.installed && isHarnessAvailable(harness);
        return {
          harnessInstanceId: harness.instanceId,
          name:
            harness.displayName?.trim() || HARNESS_DISPLAY_NAMES[harness.driver] || harness.driver,
          driver: harness.driver,
          ...(harness.auth.label ? { plan: harness.auth.label } : {}),
          ...(limitsFrom ? { limitsFrom } : {}),
          ...(hubs.length > 0 ? { hubSourceIds: hubs } : {}),
          ...(available
            ? readingsOf(harness.usageLimits, now)
            : { status: "harnessUnavailable", windows: [], meters: [] }),
        };
      }),
    sources: sources.map((source, index) => ({
      sourceId: aliases.get(source.id) ?? `source-${index + 1}`,
      kind: source.kind,
      label:
        input.userLabels[source.id]?.label?.trim() ||
        `${SOURCE_KIND_NAMES[source.kind] ?? source.kind} source ${index + 1}`,
      checkedAt: source.checkedAt,
      ...(source.error === undefined ? {} : { error: sourceError(source.error) }),
      ...(source.unreadProviders?.length ? { unreadProviders: source.unreadProviders } : {}),
      accounts:
        source.error !== undefined
          ? []
          : [
              ...source.accounts.map((account, index) => {
                const same = sameAccount.get(account);
                const number = source.accounts
                  .slice(0, index + 1)
                  .filter((other) => other.driver === account.driver).length;
                return {
                  label: `${HARNESS_DISPLAY_NAMES[account.driver] ?? account.driver} account ${number}`,
                  driver: account.driver,
                  ...(account.plan ? { plan: account.plan } : {}),
                  ...(same === undefined ? {} : { sameAccountAs: same }),
                  ...readingsOf(account.usageLimits, now),
                };
              }),
              ...(source.quotaAccounts ?? []).map((account) => ({
                label: account.label,
                ...(account.service ? { service: account.service } : {}),
                ...(account.harnessInstanceId
                  ? { harnessInstanceId: account.harnessInstanceId }
                  : {}),
                ...readingsOf(
                  {
                    checkedAt: source.checkedAt,
                    windows: account.windows,
                    meters: account.meters,
                  },
                  now,
                ),
              })),
            ],
    })),
  };
}
