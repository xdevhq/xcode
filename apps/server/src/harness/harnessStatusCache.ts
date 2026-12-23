import {
  type HarnessInstanceId,
  type ServerHarness,
  ServerHarness as ServerHarnessSchema,
} from "@xcode/contracts";
import { causeErrorTag } from "@xcode/shared/observability";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { writeFileStringAtomically } from "@xcode/shared/atomicWrite";

const decodeHarnessStatusCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ServerHarnessSchema),
);

const mergeHarnessModels = (
  fallbackModels: ReadonlyArray<ServerHarness["models"][number]>,
  cachedModels: ReadonlyArray<ServerHarness["models"][number]>,
): ReadonlyArray<ServerHarness["models"][number]> => {
  const fallbackSlugs = new Set(fallbackModels.map((model) => model.slug));
  // Settings already supply current custom models; cached rows could resurrect removed ones.
  return [
    ...fallbackModels,
    ...cachedModels.filter((model) => !model.isCustom && !fallbackSlugs.has(model.slug)),
  ];
};

const BUILT_IN_DRIVER_ORDER: ReadonlyArray<string> = [
  "codex",
  "claudeAgent",
  "cursor",
  "opencode",
  "antigravity",
  "fx",
  "kiro",
];

const driverRank = (driver: string): number => {
  const index = BUILT_IN_DRIVER_ORDER.indexOf(driver);
  return index === -1 ? BUILT_IN_DRIVER_ORDER.length : index;
};

export const orderHarnessSnapshots = (
  harnesses: ReadonlyArray<ServerHarness>,
): ReadonlyArray<ServerHarness> =>
  [...harnesses].toSorted(
    (left, right) =>
      driverRank(left.driver) - driverRank(right.driver) ||
      left.driver.localeCompare(right.driver) ||
      (left.displayName ?? "").localeCompare(right.displayName ?? "") ||
      left.instanceId.localeCompare(right.instanceId),
  );

export const isCachedHarnessCorrelated = (input: {
  readonly cachedHarness: ServerHarness;
  readonly fallbackHarness: ServerHarness;
}): boolean =>
  input.cachedHarness.instanceId === input.fallbackHarness.instanceId &&
  input.cachedHarness.driver === input.fallbackHarness.driver;

export const hydrateCachedHarness = (input: {
  readonly cachedHarness: ServerHarness;
  readonly fallbackHarness: ServerHarness;
}): ServerHarness => {
  if (!isCachedHarnessCorrelated(input)) {
    return input.fallbackHarness;
  }

  if (
    !input.fallbackHarness.enabled ||
    input.cachedHarness.enabled !== input.fallbackHarness.enabled ||
    input.cachedHarness.auth.subscriptionSharing !== input.fallbackHarness.auth.subscriptionSharing
  ) {
    return input.fallbackHarness;
  }

  const { message: _fallbackMessage, ...fallbackWithoutMessage } = input.fallbackHarness;
  const models = mergeHarnessModels(input.fallbackHarness.models, input.cachedHarness.models);
  const hydratedHarness: ServerHarness = {
    ...fallbackWithoutMessage,
    models: input.fallbackHarness.auth.subscriptionSharing
      ? models.map((model) =>
          model.supportsAudioInput ? { ...model, supportsAudioInput: false } : model,
        )
      : models,
    installed: input.cachedHarness.installed,
    version: input.cachedHarness.version,
    status: input.cachedHarness.status,
    auth: input.cachedHarness.auth,
    checkedAt: input.cachedHarness.checkedAt,
    slashCommands: input.cachedHarness.slashCommands,
    skills: input.cachedHarness.skills,
    // Not from a probe of this run. An older build can have saved it without an endpoint marker,
    // so analytics does not trust its model names. The first probe replaces it.
    modelsIncomplete: true,
  };

  return input.cachedHarness.message
    ? { ...hydratedHarness, message: input.cachedHarness.message }
    : hydratedHarness;
};

/** Require matching instanceId and driver before hydration; filenames alone cannot authorize routing. */
export const resolveHarnessStatusCachePath = Effect.fn("resolveHarnessStatusCachePath")(
  function* (input: {
    readonly cacheDir: string;
    readonly instanceId: HarnessInstanceId;
  }): Effect.fn.Return<string, never, Path.Path> {
    const path = yield* Path.Path;
    return path.join(input.cacheDir, `${input.instanceId}.json`);
  },
);

export const readHarnessStatusCache = Effect.fn("harnessStatusCache.readHarnessStatusCache")(
  function* (filePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return undefined;
    }

    const raw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return undefined;
    }

    return yield* decodeHarnessStatusCache(trimmed).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) =>
          Effect.logWarning("failed to parse provider status cache, ignoring", {
            path: filePath,
            errorTag: causeErrorTag(cause),
          }).pipe(Effect.as(undefined)),
        onSuccess: Effect.succeed,
      }),
    );
  },
);

export const writeHarnessStatusCache = (input: {
  readonly filePath: string;
  readonly harness: ServerHarness;
}) => {
  const { updateState: _updateState, ...cacheableHarness } = input.harness;
  return writeFileStringAtomically({
    filePath: input.filePath,
    contents: `${JSON.stringify(cacheableHarness, null, 2)}\n`,
  });
};
