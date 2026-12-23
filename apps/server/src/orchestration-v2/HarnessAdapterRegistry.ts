import {
  HarnessInstanceId,
  HarnessSetupError,
  type OrchestrationV2HarnessCapabilities,
  type ServerHarness,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ModelManifest from "../harness/ModelManifest.ts";
import { brokenRuntimeError } from "../harness/harnessCompatibility.ts";
import * as HarnessInstanceRegistry from "../harness/HarnessInstanceRegistry.ts";
import { HarnessAdapterDriverCreateError } from "@xcode/harness-core/server/adapterDriver";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";

const isHarnessSetupError = Schema.is(HarnessSetupError);

export class HarnessAdapterRegistryLookupError extends Schema.TaggedError<HarnessAdapterRegistryLookupError>()(
  "HarnessAdapterRegistryLookupError",
  {
    instanceId: HarnessInstanceId,
  },
) {
  override get message(): string {
    if (this.instanceId === "grok") {
      return "The legacy Grok Build ACP integration was retired. Choose another provider to continue.";
    }
    return `No orchestration provider adapter is registered for ${this.instanceId}.`;
  }
}

export class HarnessAdapterRegistryMetadataError extends Schema.TaggedError<HarnessAdapterRegistryMetadataError>()(
  "HarnessAdapterRegistryMetadataError",
  { instanceId: HarnessInstanceId, cause: Schema.Defect() },
) {}

export const HarnessAdapterRegistryV2Error = Schema.Union([
  HarnessAdapterRegistryLookupError,
  HarnessAdapterRegistryMetadataError,
  HarnessAdapterDriverCreateError,
]);
export type HarnessAdapterRegistryV2Error = typeof HarnessAdapterRegistryV2Error.Type;

export interface HarnessAdapterRegistryV2Shape {
  readonly get: (
    instanceId: HarnessInstanceId,
  ) => Effect.Effect<HarnessAdapter.HarnessAdapter["Service"], HarnessAdapterRegistryV2Error>;
  readonly list: () => Effect.Effect<ReadonlyArray<HarnessInstanceId>>;
  readonly getMetadata?: (instanceId: HarnessInstanceId) => Effect.Effect<
    {
      readonly driver: HarnessAdapter.HarnessAdapter["Service"]["driver"];
      readonly continuationKey: string;
      readonly enabled: boolean;
      readonly capabilities: OrchestrationV2HarnessCapabilities;
    },
    HarnessAdapterRegistryV2Error
  >;
}

export class HarnessAdapterRegistryV2 extends Context.Service<
  HarnessAdapterRegistryV2,
  HarnessAdapterRegistryV2Shape
>()("xcode/orchestration-v2/HarnessAdapterRegistry/HarnessAdapterRegistryV2") {}

export const layerFromHarnessInstanceRegistry: Layer.Layer<
  HarnessAdapterRegistryV2,
  never,
  HarnessInstanceRegistry.HarnessInstanceRegistry | ModelManifest.ModelManifest
> = Layer.effect(
  HarnessAdapterRegistryV2,
  Effect.gen(function* () {
    const instances = yield* HarnessInstanceRegistry.HarnessInstanceRegistry;
    const manifest = yield* ModelManifest.ModelManifest;
    return HarnessAdapterRegistryV2.of({
      get: Effect.fn("HarnessAdapterRegistryV2.get")(function (instanceId) {
        return instances.getInstance(instanceId).pipe(
          Effect.flatMap((instance) => {
            if (instance === undefined)
              return new HarnessAdapterRegistryLookupError({ instanceId });
            const adapter = instance.orchestrationAdapter;
            const auth = instance.auth;
            const refuseBroken = Effect.fnUntraced(function* (snapshot: ServerHarness) {
              return snapshot.version
                ? brokenRuntimeError({
                    instanceId,
                    name: snapshot.displayName ?? instance.displayName ?? adapter.driver,
                    version: snapshot.version,
                    advisory: ModelManifest.harnessCompatibility(
                      yield* manifest.current,
                      adapter.driver,
                      snapshot.version,
                    ),
                  })
                : undefined;
            });
            return Effect.succeed({
              ...adapter,
              openSession: (input) => {
                const open = Effect.gen(function* () {
                  if (!adapter.checksVersionAtHandshake) {
                    let refused = yield* refuseBroken(yield* instance.snapshot.getSnapshot);
                    // The last probe may predate an update, so look again before refusing.
                    if (refused) refused = yield* refuseBroken(yield* instance.snapshot.refresh);
                    if (refused) return yield* refused;
                  }
                  if (!auth) return yield* adapter.openSession(input);
                  const binding = auth.credentialBinding;
                  const related = binding
                    ? (yield* instances.listInstances).filter(
                        (instance) =>
                          instance.auth?.credentialBinding?.key === binding.key &&
                          instance.auth.credentialBinding.owner === binding.owner,
                      )
                    : [instance];
                  for (const instance of related) {
                    if (
                      instance.auth?.isChangingCredentials &&
                      (yield* instance.auth.isChangingCredentials)
                    )
                      return yield* new HarnessSetupError({
                        instanceId,
                        operation: "session",
                        detail: "This provider's sign-in is changing. Try again after it finishes.",
                      });
                  }
                  let admitted: Effect.Effect<
                    HarnessAdapter.HarnessAdapterSessionRuntime,
                    HarnessAdapter.HarnessAdapterError | HarnessSetupError,
                    Scope.Scope
                  > = adapter.openSession(input);
                  // Shared credential changes must interrupt a peer's startup too.
                  for (const peer of related) {
                    if (peer.auth?.withAccess) admitted = peer.auth.withAccess(admitted);
                  }
                  return yield* admitted;
                });
                return open.pipe(
                  Effect.mapError((cause) =>
                    isHarnessSetupError(cause)
                      ? new HarnessAdapter.HarnessAdapterOpenSessionError({
                          driver: adapter.driver,
                          harnessSessionId: input.harnessSessionId,
                          cause,
                        })
                      : cause,
                  ),
                );
              },
            } satisfies HarnessAdapter.HarnessAdapter["Service"]);
          }),
        );
      }),
      list: Effect.fn("HarnessAdapterRegistryV2.list")(function () {
        return instances.listInstances.pipe(
          Effect.map((available) => available.map((instance) => instance.instanceId)),
        );
      }),
      getMetadata: Effect.fn("HarnessAdapterRegistry.getMetadata")(function* (instanceId) {
        const instance = yield* instances.getInstance(instanceId);
        if (instance === undefined) {
          return yield* new HarnessAdapterRegistryLookupError({ instanceId });
        }
        const capabilities = yield* instance.orchestrationAdapter
          .getCapabilities()
          .pipe(
            Effect.mapError(
              (cause) => new HarnessAdapterRegistryMetadataError({ instanceId, cause }),
            ),
          );
        return {
          driver: instance.driverKind,
          continuationKey: instance.continuationIdentity.continuationKey,
          enabled: instance.enabled,
          capabilities,
        };
      }),
    });
  }),
);

function makeRegistry(
  adapters: ReadonlyArray<HarnessAdapter.HarnessAdapter["Service"]>,
  continuationKeys?: Readonly<Record<string, string>>,
): HarnessAdapterRegistryV2Shape {
  const get = Effect.fn("HarnessAdapterRegistry.get")(function* (instanceId: HarnessInstanceId) {
    const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
    if (!adapter) {
      return yield* new HarnessAdapterRegistryLookupError({ instanceId });
    }
    return adapter;
  });
  return {
    get,
    list: () => Effect.succeed(adapters.map((adapter) => adapter.instanceId)),
    ...(continuationKeys === undefined
      ? {}
      : {
          getMetadata: Effect.fn("HarnessAdapterRegistry.getMetadata")(function* (instanceId) {
            const adapter = yield* get(instanceId);
            const capabilities = yield* adapter
              .getCapabilities()
              .pipe(
                Effect.mapError(
                  (cause) => new HarnessAdapterRegistryMetadataError({ instanceId, cause }),
                ),
              );
            return {
              driver: adapter.driver,
              continuationKey: continuationKeys[instanceId] ?? `${adapter.driver}:${instanceId}`,
              enabled: true,
              capabilities,
            };
          }),
        }),
  };
}

export function layerFromAdapters(
  adapters: ReadonlyArray<HarnessAdapter.HarnessAdapter["Service"]>,
  options?: { readonly continuationKeys?: Readonly<Record<string, string>> },
): Layer.Layer<HarnessAdapterRegistryV2> {
  return Layer.succeed(
    HarnessAdapterRegistryV2,
    HarnessAdapterRegistryV2.of(makeRegistry(adapters, options?.continuationKeys)),
  );
}

export function layerFromAdaptersEffect<R, E>(
  adapters: Effect.Effect<ReadonlyArray<HarnessAdapter.HarnessAdapter["Service"]>, E, R>,
): Layer.Layer<HarnessAdapterRegistryV2, E, Exclude<R, Scope.Scope>> {
  return Layer.effect(
    HarnessAdapterRegistryV2,
    adapters.pipe(Effect.map((entries) => HarnessAdapterRegistryV2.of(makeRegistry(entries)))),
  );
}

export function layerSingle(
  adapter: HarnessAdapter.HarnessAdapter["Service"],
): Layer.Layer<HarnessAdapterRegistryV2> {
  return layerFromAdapters([adapter]);
}
