import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SecretReference } from "./secretReference.ts";

const HARNESS_SLUG_MAX_CHARS = 64;
const HARNESS_SLUG_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const ENVIRONMENT_VARIABLE_NAME_MAX_CHARS = 128;
const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const slugSchema = TrimmedNonEmptyString.check(
  Schema.isMaxLength(HARNESS_SLUG_MAX_CHARS),
  Schema.isPattern(HARNESS_SLUG_PATTERN),
);

export const HarnessDriverKind = slugSchema.pipe(Schema.brand("HarnessDriverKind"));
export type HarnessDriverKind = typeof HarnessDriverKind.Type;

export const isHarnessDriverKind = Schema.is(HarnessDriverKind);

export const HarnessInstanceId = slugSchema.pipe(Schema.brand("HarnessInstanceId"));
export type HarnessInstanceId = typeof HarnessInstanceId.Type;

export const HarnessInstanceEnvironmentVariableName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(ENVIRONMENT_VARIABLE_NAME_MAX_CHARS),
  Schema.isPattern(ENVIRONMENT_VARIABLE_NAME_PATTERN),
);
export type HarnessInstanceEnvironmentVariableName =
  typeof HarnessInstanceEnvironmentVariableName.Type;

const HarnessInstanceEnvironmentVariableValue = Schema.Struct({
  name: HarnessInstanceEnvironmentVariableName,
  value: Schema.Union([Schema.String, SecretReference]),
  sensitive: Schema.Boolean,
  valueRedacted: Schema.optionalKey(Schema.Boolean),
});

// A reference is encoded beside an empty value so older servers and clients still decode it.
const StoredHarnessInstanceEnvironmentVariable = Schema.Struct({
  name: HarnessInstanceEnvironmentVariableName,
  value: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  sensitive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  valueRedacted: Schema.optionalKey(Schema.Boolean),
  secret: Schema.optionalKey(SecretReference),
});

export const HarnessInstanceEnvironmentVariable = StoredHarnessInstanceEnvironmentVariable.pipe(
  Schema.decodeTo(
    Schema.toType(HarnessInstanceEnvironmentVariableValue),
    SchemaTransformation.transform<
      typeof HarnessInstanceEnvironmentVariableValue.Type,
      typeof StoredHarnessInstanceEnvironmentVariable.Type
    >({
      decode: ({ secret, ...variable }) =>
        secret === undefined ? variable : { ...variable, value: secret, sensitive: true },
      encode: ({ value, ...variable }) =>
        typeof value === "string"
          ? { ...variable, value }
          : { ...variable, value: "", secret: value },
    }),
  ),
);
export type HarnessInstanceEnvironmentVariable = typeof HarnessInstanceEnvironmentVariable.Type;

export const HarnessInstanceEnvironment = Schema.Array(HarnessInstanceEnvironmentVariable);
export type HarnessInstanceEnvironment = typeof HarnessInstanceEnvironment.Type;

/** What drivers receive: every secret reference has been read into a plain value. */
export type ResolvedHarnessInstanceEnvironment = ReadonlyArray<
  Omit<HarnessInstanceEnvironmentVariable, "value"> & { readonly value: string }
>;

/** Whether X Code may read this provider's local usage files and sign-in. Unset means not asked yet. */
export const HarnessUsageAccess = Schema.Literals(["allowed", "denied"]);
export type HarnessUsageAccess = typeof HarnessUsageAccess.Type;

/** Drivers decode their own config; unknown-driver envelopes round-trip verbatim across versions. */
export const HarnessInstanceConfig = Schema.Struct({
  driver: HarnessDriverKind,
  displayName: Schema.optional(TrimmedNonEmptyString),
  accentColor: Schema.optional(TrimmedNonEmptyString),
  environment: Schema.optionalKey(HarnessInstanceEnvironment),
  enabled: Schema.optionalKey(Schema.Boolean),
  usageAccess: Schema.optionalKey(HarnessUsageAccess),
  config: Schema.optionalKey(Schema.Unknown),
});
export type HarnessInstanceConfig = typeof HarnessInstanceConfig.Type;

/** The user's answer recorded on an instance; a default instance with no entry gets one. */
export const withHarnessUsageAccess = (
  instance: HarnessInstanceConfig | undefined,
  driver: HarnessDriverKind,
  usageAccess: HarnessUsageAccess,
): HarnessInstanceConfig => ({ ...(instance ?? { driver }), usageAccess });

export const HarnessInstanceMutation = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("create"),
    instanceId: HarnessInstanceId,
    instance: HarnessInstanceConfig,
  }),
  Schema.Struct({
    operation: Schema.Literal("upsert"),
    instanceId: HarnessInstanceId,
    instance: HarnessInstanceConfig,
  }),
  Schema.Struct({
    operation: Schema.Literal("remove"),
    instanceId: HarnessInstanceId,
  }),
]);
export type HarnessInstanceMutation = typeof HarnessInstanceMutation.Type;

export const HarnessInstanceConfigMap = Schema.Record(HarnessInstanceId, HarnessInstanceConfig);
export type HarnessInstanceConfigMap = typeof HarnessInstanceConfigMap.Type;

/** Driver-kind ids keep stored selections routable without migration. */
export const defaultInstanceIdForDriver = (driver: HarnessDriverKind): HarnessInstanceId =>
  HarnessInstanceId.make(driver);
