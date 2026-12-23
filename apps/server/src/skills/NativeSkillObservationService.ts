// oxlint-disable effecttsgo/node-builtin-import -- Runs outside an Effect runtime.
import * as NodeCrypto from "node:crypto";

import type {
  HarnessInstanceId,
  ServerHarnessSkill,
  SkillNativeDiscoveryResult,
  SkillNativeObservationId,
  SkillNativeObservationWithPath,
  SkillReasonSummary,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

export interface NativeSkillCandidate {
  readonly nativeIdentity: string;
  readonly nativePath: string;
  readonly contentAccess?: "local" | "external";
  readonly key: string;
  readonly displayName: string;
  readonly source: string;
  readonly scopeSummary: string;
  readonly harnessEnabled?: boolean;
  readonly modelAvailable?: boolean;
  readonly userInvocable?: boolean;
}

export interface NativeSkillDiscoveryFailure {
  readonly _tag: string;
}

export function serverHarnessSkillsToNativeCandidates(
  source: string,
  skills: ReadonlyArray<ServerHarnessSkill>,
  contentAccess: "local" | "external" = "local",
): ReadonlyArray<NativeSkillCandidate> {
  return skills.map((skill) => {
    const scopeSummary = skill.scope ?? "provider";
    const pathIdentity = NodeCrypto.createHash("sha256")
      .update(skill.path)
      .digest("hex")
      .slice(0, 24);
    return {
      nativeIdentity: `${source}:${scopeSummary}:${skill.name}:${pathIdentity}`,
      nativePath: skill.path,
      contentAccess,
      key: skill.name,
      displayName: skill.displayName ?? skill.name,
      source,
      scopeSummary,
      harnessEnabled: skill.enabled,
      modelAvailable: skill.userInvocationOnly !== true,
      userInvocable: skill.userInvocable !== false,
    };
  });
}

export interface NativeSkillObservationServiceShape {
  readonly discover: (input: {
    readonly harnessInstanceId: HarnessInstanceId;
    readonly scopeId: string;
    readonly discovery: Effect.Effect<
      ReadonlyArray<NativeSkillCandidate>,
      NativeSkillDiscoveryFailure
    >;
  }) => Effect.Effect<SkillNativeDiscoveryResult>;
  readonly markUnavailable: (
    harnessInstanceId: HarnessInstanceId,
    scopeId: string,
  ) => Effect.Effect<SkillNativeDiscoveryResult>;
  readonly getObservation: (
    observationId: SkillNativeObservationId,
  ) => Effect.Effect<SkillNativeObservationWithPath | undefined>;
}

export class NativeSkillObservationService extends Context.Service<
  NativeSkillObservationService,
  NativeSkillObservationServiceShape
>()("xcode/skills/NativeSkillObservationService") {}

interface StoredNativeDiscovery {
  readonly result: SkillNativeDiscoveryResult;
  readonly observations: ReadonlyArray<SkillNativeObservationWithPath>;
}

const discoveryFailed = {
  code: "discovery_failed",
  message: "Native skill discovery failed; the last successful observation is retained.",
} as const satisfies SkillReasonSummary;

const harnessUnavailable = {
  code: "harness_unavailable",
  message: "The provider is unavailable; the last successful observation is retained.",
} as const satisfies SkillReasonSummary;

const observationId = (
  harnessInstanceId: HarnessInstanceId,
  nativeIdentity: string,
): SkillNativeObservationId =>
  `native-skill-${NodeCrypto.createHash("sha256")
    .update(harnessInstanceId)
    .update("\0")
    .update(nativeIdentity)
    .digest("hex")}` as SkillNativeObservationId;

const withoutPath = ({ nativePath: _nativePath, ...observation }: SkillNativeObservationWithPath) =>
  observation;

const withFailure = (
  observation: SkillNativeObservationWithPath,
  freshness: "stale" | "unavailable",
  attemptedAt: string,
  discoveryError: SkillReasonSummary,
): SkillNativeObservationWithPath => ({
  ...observation,
  freshness,
  attemptedAt,
  discoveryError,
});

export const layer = Layer.effect(
  NativeSkillObservationService,
  Effect.gen(function* () {
    const discoveries = yield* Ref.make<ReadonlyMap<string, StoredNativeDiscovery>>(new Map());
    const cacheKey = (harnessInstanceId: HarnessInstanceId, scopeId: string) =>
      `${harnessInstanceId}\0${scopeId}`;

    const storeFailure = Effect.fn("NativeSkillObservationService.storeFailure")(function* (
      harnessInstanceId: HarnessInstanceId,
      scopeId: string,
      freshness: "stale" | "unavailable",
      discoveryError: SkillReasonSummary,
    ) {
      const attemptedAt = DateTime.formatIso(yield* DateTime.now);
      return yield* Ref.modify(discoveries, (current) => {
        const key = cacheKey(harnessInstanceId, scopeId);
        const previous = current.get(key);
        const observations = (previous?.observations ?? []).map((observation) =>
          withFailure(observation, freshness, attemptedAt, discoveryError),
        );
        const result: SkillNativeDiscoveryResult = {
          harnessInstanceId,
          freshness,
          attemptedAt,
          observations: observations.map(withoutPath),
          discoveryError,
        };
        const next = new Map(current);
        next.set(key, { result, observations });
        return [result, next] as const;
      });
    });

    const discover: NativeSkillObservationServiceShape["discover"] = Effect.fn(
      "NativeSkillObservationService.discover",
    )(function* (input: Parameters<NativeSkillObservationServiceShape["discover"]>[0]) {
      const attemptedAt = DateTime.formatIso(yield* DateTime.now);
      const discovered = yield* Effect.exit(input.discovery);
      if (Exit.isFailure(discovered)) {
        const previous = yield* Ref.get(discoveries);
        return yield* storeFailure(
          input.harnessInstanceId,
          input.scopeId,
          previous.has(cacheKey(input.harnessInstanceId, input.scopeId)) ? "stale" : "unavailable",
          discoveryFailed,
        );
      }

      const observations = discovered.value
        .map((candidate): SkillNativeObservationWithPath => ({
          observationId: observationId(input.harnessInstanceId, candidate.nativeIdentity),
          harnessInstanceId: input.harnessInstanceId,
          nativeIdentity: candidate.nativeIdentity,
          nativePath: candidate.nativePath,
          ...(candidate.contentAccess === undefined
            ? {}
            : { contentAccess: candidate.contentAccess }),
          key: candidate.key,
          displayName: candidate.displayName,
          source: candidate.source,
          scopeSummary: candidate.scopeSummary,
          ...(candidate.harnessEnabled === undefined
            ? {}
            : { harnessEnabled: candidate.harnessEnabled }),
          ...(candidate.modelAvailable === undefined
            ? {}
            : { modelAvailable: candidate.modelAvailable }),
          ...(candidate.userInvocable === undefined
            ? {}
            : { userInvocable: candidate.userInvocable }),
          freshness: "fresh",
          observedAt: attemptedAt,
          attemptedAt,
        }))
        .sort((left, right) => left.nativeIdentity.localeCompare(right.nativeIdentity));
      const result: SkillNativeDiscoveryResult = {
        harnessInstanceId: input.harnessInstanceId,
        freshness: "fresh",
        attemptedAt,
        observations: observations.map(withoutPath),
      };
      yield* Ref.update(discoveries, (current) => {
        const next = new Map(current);
        next.set(cacheKey(input.harnessInstanceId, input.scopeId), { result, observations });
        return next;
      });
      return result;
    });

    const markUnavailable: NativeSkillObservationServiceShape["markUnavailable"] = (
      harnessInstanceId,
      scopeId,
    ) => storeFailure(harnessInstanceId, scopeId, "unavailable", harnessUnavailable);

    const getObservation: NativeSkillObservationServiceShape["getObservation"] = (id) =>
      Ref.get(discoveries).pipe(
        Effect.map((current) => {
          for (const discovery of current.values()) {
            const found = discovery.observations.find(
              (observation) => observation.observationId === id,
            );
            if (found !== undefined) return found;
          }
          return undefined;
        }),
      );

    return NativeSkillObservationService.of({ discover, markUnavailable, getObservation });
  }),
);
