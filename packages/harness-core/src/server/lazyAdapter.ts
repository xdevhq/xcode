import {
  type OrchestrationV2HarnessCapabilities,
  type HarnessDriverKind,
  type HarnessInstanceId,
  TextGenerationError,
} from "@xcode/contracts";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import {
  HarnessAdapterCapabilitiesError,
  HarnessAdapterOpenSessionError,
  HarnessAdapter,
  type HarnessAdapterError,
} from "./HarnessAdapter.ts";
import type {
  HarnessSelectionTransitionInput,
  HarnessSelectionTransitionPlan,
} from "./selectionTransition.ts";
import type { HarnessTextGeneration } from "./textGeneration.ts";

const isTextGenerationError = Schema.is(TextGenerationError);

class HarnessModuleLoadError extends Schema.TaggedError<HarnessModuleLoadError>()(
  "HarnessModuleLoadError",
  { cause: Schema.Defect() },
) {}

export const loadHarnessModule = Effect.fn("HarnessAdapter.loadModule")(function <A>(
  load: () => Promise<A>,
) {
  return Effect.tryPromise({
    try: load,
    catch: (cause) => new HarnessModuleLoadError({ cause }),
  });
});

// Text generation drivers combine their import and construction in one effect.
const failOnDefect = Effect.catchDefect((cause) =>
  Effect.fail(new HarnessModuleLoadError({ cause })),
);

export interface LazyHarnessAdapterOptions<Module, E, R> {
  readonly instanceId: HarnessInstanceId;
  readonly driver: HarnessDriverKind;
  readonly checksVersionAtHandshake?: boolean;
  readonly requiresInstallationWhileRunning?: boolean;
  readonly viewedIdlePolicy?: NonNullable<HarnessAdapter["Service"]["viewedIdlePolicy"]>;
  readonly retired?: Effect.Effect<void>;
  /**
   * Capabilities reported until the adapter loads. Omit to load the adapter on the first call.
   */
  readonly getCapabilities?: () => Effect.Effect<
    OrchestrationV2HarnessCapabilities,
    HarnessAdapterError
  >;
  readonly planSelectionTransition: (
    input: HarnessSelectionTransitionInput,
  ) => Effect.Effect<HarnessSelectionTransitionPlan, HarnessAdapterError>;
  readonly hasNeedsOwnTurn?: boolean;
  readonly hasReadSteers?: boolean;
  readonly loadModule: () => Promise<Module>;
  readonly create: (module: Module) => Effect.Effect<HarnessAdapter["Service"], E, R | Scope.Scope>;
}

/**
 * A viewer can start the import. Only a session or a capability read without
 * a static answer can construct the adapter.
 */
export const makeLazyHarnessAdapter = Effect.fn("HarnessAdapter.makeLazy")(function* <Module, E, R>(
  options: LazyHarnessAdapterOptions<Module, E, R>,
) {
  const ownerScope = yield* Effect.scope;
  const services = yield* Effect.context<R>();
  let loaded: HarnessAdapter["Service"] | undefined;

  // A send can arrive while the import is pending. Only the module is safe to
  // prepare on a read, since construction can touch the provider's home directory.
  let modulePromise: Promise<Module> | undefined;
  const loadModule = loadHarnessModule(
    () =>
      (modulePromise ??= options.loadModule().catch((cause) => {
        modulePromise = undefined;
        throw cause;
      })),
  );
  const preload = Effect.suspend(() =>
    modulePromise
      ? Effect.void
      : loadModule.pipe(
          Effect.ignore,
          Effect.forkIn(ownerScope, { startImmediately: true }),
          Effect.asVoid,
        ),
  );

  const cache = yield* Cache.makeWith(
    (_key: "adapter") =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(ownerScope);
        const adapter = yield* loadModule.pipe(
          Effect.flatMap(options.create),
          Scope.provide(scope),
          Effect.provide(services),
          Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
        );
        loaded = adapter;
        return adapter;
      }),
    {
      capacity: 1,
      // Failed loads retry on the next session open instead of poisoning the instance.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );

  return HarnessAdapter.of({
    instanceId: options.instanceId,
    preload,
    driver: options.driver,
    ...(options.checksVersionAtHandshake === undefined
      ? {}
      : { checksVersionAtHandshake: options.checksVersionAtHandshake }),
    ...(options.viewedIdlePolicy && { viewedIdlePolicy: options.viewedIdlePolicy }),
    ...(options.requiresInstallationWhileRunning && { requiresInstallationWhileRunning: true }),
    ...(options.retired === undefined ? {} : { retired: options.retired }),
    // Once loaded, the adapter is authoritative: it can learn capabilities from the live runtime.
    getCapabilities: Effect.fn("HarnessAdapter.lazyGetCapabilities")(function* () {
      if (loaded !== undefined) return yield* loaded.getCapabilities();
      if (options.getCapabilities !== undefined) return yield* options.getCapabilities();
      const adapter = yield* Cache.get(cache, "adapter").pipe(
        Effect.mapError(
          (cause) => new HarnessAdapterCapabilitiesError({ driver: options.driver, cause }),
        ),
      );
      return yield* adapter.getCapabilities();
    }),
    planSelectionTransition: options.planSelectionTransition,
    ...(options.hasNeedsOwnTurn
      ? {
          needsOwnTurn: (input) =>
            loaded?.needsOwnTurn ? loaded.needsOwnTurn(input) : Effect.succeed(false),
        }
      : {}),
    // Asked right after a restart, before any session has loaded the adapter.
    ...(options.hasReadSteers
      ? {
          readSteers: (input) =>
            Cache.get(cache, "adapter").pipe(
              Effect.flatMap((adapter) => adapter.readSteers?.(input) ?? Effect.succeed([])),
              Effect.orElseSucceed(() => []),
            ),
        }
      : {}),
    openSession: Effect.fn("HarnessAdapter.lazyOpenSession")(function* (input) {
      const adapter = yield* Cache.get(cache, "adapter").pipe(
        Effect.mapError(
          (cause) =>
            new HarnessAdapterOpenSessionError({
              driver: options.driver,
              harnessSessionId: input.harnessSessionId,
              cause,
            }),
        ),
      );
      return yield* adapter.openSession(input);
    }),
  });
});

export interface LazyHarnessTextGenerationOptions<E, R> {
  readonly driver: HarnessDriverKind;
  readonly load: Effect.Effect<HarnessTextGeneration, E, R | Scope.Scope>;
}

/**
 * Defers importing and constructing a provider's text-generation service until a
 * text-generation method is invoked.
 */
export const makeLazyHarnessTextGeneration = Effect.fn("HarnessTextGeneration.makeLazy")(function* <
  E,
  R,
>(options: LazyHarnessTextGenerationOptions<E, R>) {
  const ownerScope = yield* Effect.scope;
  const services = yield* Effect.context<R>();

  const cache = yield* Cache.makeWith(
    (_key: "textGeneration") =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(ownerScope);
        return yield* options.load.pipe(
          failOnDefect,
          Scope.provide(scope),
          Effect.provide(services),
          Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
        );
      }),
    {
      capacity: 1,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );

  const resolve = (operation: string) =>
    Cache.get(cache, "textGeneration").pipe(
      Effect.mapError((cause) =>
        isTextGenerationError(cause)
          ? cause
          : new TextGenerationError({
              operation,
              detail: `Failed to load ${options.driver} text generation.`,
              cause,
            }),
      ),
    );

  return {
    generateTranscriptionPostProcessing: (input) =>
      Effect.flatMap(resolve("generateTranscriptionPostProcessing"), (service) =>
        service.generateTranscriptionPostProcessing(input),
      ),
    generateCommitMessage: (input) =>
      Effect.flatMap(resolve("generateCommitMessage"), (service) =>
        service.generateCommitMessage(input),
      ),
    generatePrContent: (input) =>
      Effect.flatMap(resolve("generatePrContent"), (service) => service.generatePrContent(input)),
    generateBranchName: (input) =>
      Effect.flatMap(resolve("generateBranchName"), (service) => service.generateBranchName(input)),
    generateThreadTitle: (input) =>
      Effect.flatMap(resolve("generateThreadTitle"), (service) =>
        service.generateThreadTitle(input),
      ),
    generateReviewGuide: (input) =>
      Effect.flatMap(resolve("generateReviewGuide"), (service) =>
        service.generateReviewGuide(input),
      ),
    extractMemoryFacts: (input) =>
      Effect.flatMap(resolve("extractMemoryFacts"), (service) => service.extractMemoryFacts(input)),
    describeImage: (input) =>
      Effect.flatMap(resolve("describeImage"), (service) => service.describeImage(input)),
    webSearch: (input) =>
      Effect.flatMap(resolve("webSearch"), (service) => service.webSearch(input)),
  } satisfies HarnessTextGeneration;
});
