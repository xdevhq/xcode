/** Reconcile closes removed/replaced scopes before creating replacements: at most one live instance per id. */
import type {
  HarnessInstanceConfigMap,
  HarnessInstanceId,
  SecretReference,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface HarnessInstanceRegistryMutatorShape {
  readonly reconcile: (configMap: HarnessInstanceConfigMap) => Effect.Effect<void>;
  /** Re-reads the secrets of every instance, or one, and rebuilds those whose secrets changed. */
  readonly reloadSecrets: (instanceId?: HarnessInstanceId) => Effect.Effect<void>;
  /** Rebuilds these live instances from their current configuration and the host environment. */
  readonly rebuild: (instanceIds: ReadonlyArray<HarnessInstanceId>) => Effect.Effect<void>;
  /**
   * Rebuilds the instances that read `reference` with `value`, keeping the other secrets a live
   * instance holds, and returns them. A parked instance reads its other secrets from the resolver.
   */
  readonly applySecret: (
    reference: SecretReference,
    value: string,
  ) => Effect.Effect<ReadonlyArray<HarnessInstanceId>>;
}

export class HarnessInstanceRegistryMutator extends Context.Service<
  HarnessInstanceRegistryMutator,
  HarnessInstanceRegistryMutatorShape
>()("xcode/harness/HarnessInstanceRegistryMutator") {}
