import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { HarnessDriverKind, HarnessInstanceId } from "./harnessInstance.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";

/** Stable per-harness ids let sparse updates merge with full probes. */
export const ServerHarnessUsageWindow = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: Schema.Literals(["session", "weekly", "monthly", "other"]),
  label: TrimmedNonEmptyString,
  /** When present, this limit applies only to these provider model IDs. */
  modelIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  providerIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  usedPercent: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  resetsAt: Schema.optional(IsoDateTime),
  windowDurationMins: Schema.optional(NonNegativeInt),
});
export type ServerHarnessUsageWindow = typeof ServerHarnessUsageWindow.Type;

/** A currency code such as "USD", or a unit such as "credits"; amounts never mix units. */
const UsageMeterCurrency = TrimmedNonEmptyString.check(Schema.isMaxLength(16));
const NonNegativeAmount = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0));

/** A prepaid balance has no percent and no reset. */
export const UsageBalanceMeter = Schema.Struct({
  type: Schema.Literal("balance"),
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  amount: Schema.Number,
  currency: UsageMeterCurrency,
  warnBelow: Schema.optional(Schema.Number),
});
export type UsageBalanceMeter = typeof UsageBalanceMeter.Type;

/** Spend against a cap; a cap of 0 allows no spend and has no percentage. */
export const UsageSpendMeter = Schema.Struct({
  type: Schema.Literal("spend"),
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  used: NonNegativeAmount,
  cap: NonNegativeAmount,
  currency: UsageMeterCurrency,
  /** Spend with a period also counts as a usage window of that kind. */
  period: Schema.optional(ServerHarnessUsageWindow.fields.kind),
  resetsAt: Schema.optional(IsoDateTime),
});
export type UsageSpendMeter = typeof UsageSpendMeter.Type;

export const UsageMeter = Schema.Union([UsageBalanceMeter, UsageSpendMeter]);
export type UsageMeter = typeof UsageMeter.Type;

/** Drops unknown or invalid meters one by one. */
export const UsageMeters = ForwardCompatibleArray(UsageMeter);

/** One kind of banked reset, such as Claude's weekly reset or its Fable-only reset. */
export const ServerHarnessResetCreditOption = Schema.Struct({
  creditId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: TrimmedNonEmptyString,
  availableCount: NonNegativeInt,
  expiresAt: Schema.optional(IsoDateTime),
});
export type ServerHarnessResetCreditOption = typeof ServerHarnessResetCreditOption.Type;

export const ServerHarnessResetCredits = Schema.Struct({
  availableCount: NonNegativeInt,
  nextExpiresAt: Schema.optional(IsoDateTime),
  /** Pins hub redemption to the displayed credit, including retries from another client. */
  nextCreditId: Schema.optional(TrimmedNonEmptyString),
  /** Present when resets differ in what they refill; redeem one by its `creditId`. */
  options: Schema.optional(ForwardCompatibleArray(ServerHarnessResetCreditOption)),
});
export type ServerHarnessResetCredits = typeof ServerHarnessResetCredits.Type;

/** Clear bars for unavailable accounts; retain last good bars after a failed probe. */
export const ServerHarnessUsageLimits = Schema.Struct({
  checkedAt: IsoDateTime,
  windows: ForwardCompatibleArray(ServerHarnessUsageWindow),
  meters: Schema.optional(UsageMeters),
  /** Clients without `meters` read a $0 monthly cap from this flag. */
  zeroSpendCap: Schema.optional(Schema.Boolean),
  credentialFingerprint: Schema.optional(TrimmedNonEmptyString),
  resetCredits: Schema.optional(ServerHarnessResetCredits),
  externalUsage: Schema.optional(
    Schema.Struct({
      label: TrimmedNonEmptyString,
      url: TrimmedNonEmptyString,
    }),
  ),
  /** Limits need X Code to read the harness's sign-in, and the user has not allowed usage access. */
  needsUsageAccess: Schema.optional(Schema.Literal(true)),
  /** Set with `needsUsageAccess` when the user turned usage access off instead of not answering. */
  usageAccessDenied: Schema.optional(Schema.Literal(true)),
  unavailable: Schema.optional(
    Schema.Struct({
      reason: Schema.Literals(["unsupported", "probeFailed"]),
      message: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
});
export type ServerHarnessUsageLimits = typeof ServerHarnessUsageLimits.Type;

/** Partial updates merge windows by id; omitted windows remain unchanged. */
export const HarnessUsageLimitsUpdate = Schema.Struct({
  windows: Schema.Array(ServerHarnessUsageWindow),
});
export type HarnessUsageLimitsUpdate = typeof HarnessUsageLimitsUpdate.Type;

export const UsageLimitSourceAccount = Schema.Struct({
  id: TrimmedNonEmptyString,
  driver: HarnessDriverKind,
  email: Schema.optional(TrimmedNonEmptyString),
  plan: Schema.optional(TrimmedNonEmptyString),
  workspaceId: Schema.optional(TrimmedNonEmptyString),
  /** The models the hub routes to this account. */
  models: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  usageLimits: ServerHarnessUsageLimits,
});
export type UsageLimitSourceAccount = typeof UsageLimitSourceAccount.Type;

const HttpQuotaWindowV1 = Schema.Struct({
  id: ServerHarnessUsageWindow.fields.id,
  kind: ServerHarnessUsageWindow.fields.kind,
  label: ServerHarnessUsageWindow.fields.label,
  usedPercent: ServerHarnessUsageWindow.fields.usedPercent,
  resetsAt: ServerHarnessUsageWindow.fields.resetsAt,
});

const HttpQuotaResponseV1 = Schema.Struct({
  version: Schema.Literal(1),
  accounts: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      label: TrimmedNonEmptyString,
      harnessInstanceId: Schema.optional(HarnessInstanceId),
      windows: Schema.Array(HttpQuotaWindowV1),
    }),
  ),
});

const emptyList = Effect.succeed([]);

const HttpQuotaResponseV2 = Schema.Struct({
  version: Schema.Literal(2),
  accounts: ForwardCompatibleArray(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      label: TrimmedNonEmptyString,
      /** The service that bills this account, in the vocabulary of `model.provider`. */
      service: Schema.optional(TrimmedNonEmptyString),
      harnessInstanceId: Schema.optional(HarnessInstanceId),
      windows: ForwardCompatibleArray(ServerHarnessUsageWindow).pipe(
        Schema.withDecodingDefault(emptyList),
      ),
      meters: UsageMeters.pipe(Schema.withDecodingDefault(emptyList)),
    }),
  ),
});

/** What an HTTP or command usage source returns. */
export const HttpQuotaResponse = Schema.Union([HttpQuotaResponseV1, HttpQuotaResponseV2]);
export type HttpQuotaResponse = typeof HttpQuotaResponse.Type;

export const HttpQuotaAccount = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  service: Schema.optional(TrimmedNonEmptyString),
  harnessInstanceId: Schema.optional(HarnessInstanceId),
  windows: Schema.Array(ServerHarnessUsageWindow),
  meters: Schema.optional(UsageMeters),
});
export type HttpQuotaAccount = typeof HttpQuotaAccount.Type;

export const UsageLimitSourceKind = Schema.Literals(["cliproxy", "http", "command"]);
export type UsageLimitSourceKind = typeof UsageLimitSourceKind.Type;

export const UsageLimitSourceSnapshot = Schema.Struct({
  id: UsageLimitSourceId,
  kind: UsageLimitSourceKind,
  label: TrimmedNonEmptyString,
  /** Origin of the hub, which also serves the agents sent through it. */
  origin: Schema.optional(TrimmedNonEmptyString),
  /** Origin and base path of the hub, which tell apart hubs served from one origin. */
  endpoint: Schema.optional(TrimmedNonEmptyString),
  checkedAt: IsoDateTime,
  accounts: ForwardCompatibleArray(UsageLimitSourceAccount),
  quotaAccounts: Schema.optional(ForwardCompatibleArray(HttpQuotaAccount)),
  /** Hub provider names of enabled accounts that X Code cannot read. */
  unreadProviders: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  error: Schema.optional(TrimmedNonEmptyString),
});
export type UsageLimitSourceSnapshot = typeof UsageLimitSourceSnapshot.Type;

export const UsageLimitSourceSnapshots = ForwardCompatibleArray(UsageLimitSourceSnapshot);
export type UsageLimitSourceSnapshots = typeof UsageLimitSourceSnapshots.Type;

export const UsageLimitSourceConsumeResetCreditInput = Schema.Struct({
  sourceId: UsageLimitSourceId,
  accountId: TrimmedNonEmptyString,
  creditId: TrimmedNonEmptyString,
});
export type UsageLimitSourceConsumeResetCreditInput =
  typeof UsageLimitSourceConsumeResetCreditInput.Type;

export const HarnessConsumeResetCreditInput = Schema.Union([
  Schema.Struct({
    instanceId: HarnessInstanceId,
    creditId: Schema.optional(TrimmedNonEmptyString),
  }),
  UsageLimitSourceConsumeResetCreditInput,
]);
export type HarnessConsumeResetCreditInput = typeof HarnessConsumeResetCreditInput.Type;

export class UsageLimitSourceError extends Schema.TaggedError<UsageLimitSourceError>()(
  "UsageLimitSourceError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export const HarnessConsumeResetCreditOutcome = Schema.Literals([
  "reset",
  "nothingToReset",
  "noCredit",
  "alreadyRedeemed",
]);
export type HarnessConsumeResetCreditOutcome = typeof HarnessConsumeResetCreditOutcome.Type;

export const HarnessConsumeResetCreditResult = Schema.Struct({
  outcome: HarnessConsumeResetCreditOutcome,
  warning: Schema.optional(TrimmedNonEmptyString),
});
export type HarnessConsumeResetCreditResult = typeof HarnessConsumeResetCreditResult.Type;

export const UsageLimitsReport = Schema.Struct({
  createdAt: IsoDateTime,
  accounts: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      driver: HarnessDriverKind,
      label: TrimmedNonEmptyString,
      plan: Schema.optional(TrimmedNonEmptyString),
      email: Schema.optional(TrimmedNonEmptyString),
      sourceLabel: Schema.optional(TrimmedNonEmptyString),
      instanceId: Schema.optional(HarnessInstanceId),
      resetCreditInput: Schema.optional(HarnessConsumeResetCreditInput),
      displayName: Schema.optional(Schema.String),
      accentColor: Schema.optional(Schema.String),
      limits: ServerHarnessUsageLimits,
    }),
  ),
  notices: Schema.Array(Schema.String),
});
export type UsageLimitsReport = typeof UsageLimitsReport.Type;
