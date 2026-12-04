// Context tags are runtime singletons; drivers need multiple instances.
import type {
  HarnessConsumeResetCreditOutcome,
  AcpRegistryListSessionsResult,
  AcpRegistryListProvidersResult,
  AcpRegistryOperationError,
  AcpRegistrySetProviderInput,
  HarnessDriverKind,
  ResolvedHarnessInstanceEnvironment,
  HarnessInstanceId,
  HarnessRuntimeModeLimit,
  ServerHarness,
  ServerHarnessWorkspaceSnapshot,
} from "@xcode/contracts";
import type * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type * as HarnessAdapter from "./HarnessAdapter.ts";
import type { HarnessAuthController } from "./auth.ts";
import type { HarnessDriverError } from "./errors.ts";
import type { ManagedServerHarness } from "./snapshot.ts";
import type { HarnessTextGeneration } from "./textGeneration.ts";
import type { HarnessUsageReader } from "./usage.ts";

export interface HarnessDriverMetadata {
  readonly displayName: string;
  /** Unlabeled snapshots leave displayName out instead of reporting this one. */
  readonly snapshotOmitsDisplayName?: boolean;
  /** Defaults to true; false rejects multiple instances of a global resource. */
  readonly supportsMultipleInstances?: boolean;
  readonly hasDefaultInstance?: boolean;
}

export type HarnessWorkspaceSnapshot = ServerHarness &
  Pick<ServerHarnessWorkspaceSnapshot, "slashCommandsPending" | "optionDescriptors"> & {
    /** Set only when the directory's catalog differs from the machine snapshot's. */
    readonly workspaceModels?: ServerHarnessWorkspaceSnapshot["models"];
    /** The directory's catalog could not be read, so keep the models found before. */
    readonly workspaceModelsPending?: boolean;
  };

export {
  skillInstallTargets,
  externalOpenCodeInstallTargets,
  verifyExternalOpenCodeInstallTargets,
} from "./skillInstallTargets.ts";
export type { SkillInstallTarget, SkillInstallTargetId } from "./skillInstallTargets.ts";

export interface HarnessInstance {
  readonly nativeSkillContentAccess?: "local" | "external";
  readonly resolveSkillInstallTargets?: (
    projectRoot?: string,
  ) => Effect.Effect<
    ReadonlyArray<import("./skillInstallTargets.ts").SkillInstallTarget>,
    HarnessDriverError
  >;
  readonly instanceId: HarnessInstanceId;
  readonly driverKind: HarnessDriverKind;
  readonly continuationIdentity: HarnessContinuationIdentity;
  readonly displayName: string | undefined;
  readonly accentColor?: string | undefined;
  readonly enabled: boolean;
  readonly snapshot: ManagedServerHarness;
  readonly snapshotForCwd?: (
    cwd: string,
  ) => Effect.Effect<HarnessWorkspaceSnapshot, HarnessDriverError>;
  /**
   * Modes this instance offers that cannot run in `cwd`. Must stay cheap: clients ask whenever a
   * mode picker opens, so read configuration and never start the provider.
   */
  readonly runtimeModeLimitsForCwd?: (
    cwd: string,
  ) => Effect.Effect<ReadonlyArray<HarnessRuntimeModeLimit>>;
  /**
   * Cwds whose workspace skills or models may have changed. The registry rescans only cwds already
   * requested. The stream must end when the instance is torn down.
   */
  readonly workspaceRescans?: Stream.Stream<string>;
  readonly refreshModels?: () => Effect.Effect<void, HarnessDriverError>;
  readonly invalidateCaches?: Effect.Effect<void>;
  /** Moves a long-lived service onto a newly updated binary before its version is read back. */
  readonly afterUpdate?: Effect.Effect<void, HarnessDriverError>;
  readonly consumeResetCredit?: (
    creditId: string | undefined,
  ) => Effect.Effect<HarnessConsumeResetCreditOutcome, HarnessDriverError>;
  readonly orchestrationAdapter: HarnessAdapter.HarnessAdapterV2["Service"];
  readonly textGeneration: HarnessTextGeneration;
  readonly auth?: HarnessAuthController;
  readonly acpSessionManagement?: {
    readonly listSessions: (input: {
      readonly cwd: string;
      readonly cursor?: string;
    }) => Effect.Effect<AcpRegistryListSessionsResult, AcpRegistryOperationError>;
    readonly logout: (cwd: string) => Effect.Effect<void, AcpRegistryOperationError>;
    readonly deleteSession: (input: {
      readonly cwd: string;
      readonly sessionId: string;
    }) => Effect.Effect<void, AcpRegistryOperationError>;
    readonly listProviders: (
      cwd: string,
    ) => Effect.Effect<AcpRegistryListProvidersResult, AcpRegistryOperationError>;
    readonly setProvider: (
      input: Omit<AcpRegistrySetProviderInput, "instanceId" | "projectId"> & {
        readonly cwd: string;
      },
    ) => Effect.Effect<void, AcpRegistryOperationError>;
    readonly disableProvider: (input: {
      readonly cwd: string;
      readonly providerId: string;
    }) => Effect.Effect<void, AcpRegistryOperationError>;
  };
}

export interface HarnessContinuationIdentity {
  readonly driverKind: HarnessDriverKind;
  readonly continuationKey: string;
}

export function defaultHarnessContinuationIdentity(input: {
  readonly driverKind: HarnessDriverKind;
  readonly instanceId: HarnessInstanceId;
}): HarnessContinuationIdentity {
  return {
    driverKind: input.driverKind,
    continuationKey: `${input.driverKind}:instance:${input.instanceId}`,
  };
}

export interface HarnessDriverCreateInput<Config> {
  readonly instanceId: HarnessInstanceId;
  readonly displayName: string | undefined;
  readonly accentColor?: string | undefined;
  readonly environment: ResolvedHarnessInstanceEnvironment;
  readonly enabled: boolean;
  /**
   * Whether the user lets X Code read this provider's usage files and sign-in. Absent means not
   * allowed. Read it on each probe: it changes without recreating the instance.
   */
  readonly usageAccess?: Effect.Effect<boolean>;
  readonly config: Config;
}

/** create calls with different instanceId/config must share no mutable state. */
export interface HarnessDriver<Config, R = never, UsageR = never> {
  readonly driverKind: HarnessDriverKind;
  readonly metadata: HarnessDriverMetadata;
  // Codec keeps DecodingServices = never; Schema would widen it through AnyHarnessDriver.
  readonly configSchema: Schema.Codec<Config, unknown>;
  readonly defaultConfig: () => Config;
  /** Failures become unavailable snapshots; never throw defects. */
  readonly create: (
    input: HarnessDriverCreateInput<Config>,
  ) => Effect.Effect<HarnessInstance, HarnessDriverError, R | Scope.Scope>;
  readonly usage?: HarnessUsageReader<Config, UsageR>;
}

export type AnyHarnessDriver<R = never, UsageR = unknown> = HarnessDriver<any, R, UsageR>;

export type HarnessUsageReaderEnv<Driver> =
  Driver extends HarnessDriver<any, any, infer UsageR> ? UsageR : never;
