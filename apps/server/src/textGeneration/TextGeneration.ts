import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ModelSelection, ProjectId, HarnessInstanceId } from "@xcode/contracts";
import {
  isHarnessAvailable,
  isHarnessTextGenerationCapable,
  resolveProjectHarnessInstanceEnabled,
  VISION_MODEL_DRIVERS,
  WEB_SEARCH_MODEL_DRIVERS,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import { exhaustedUsageWindow } from "@xcode/shared/usageLimits";
import { fallbackTextGenerationModelSelection } from "@xcode/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import type { HarnessTextGeneration } from "@xcode/harness-core/server/textGeneration";
import { TextGenerationError } from "@xcode/contracts";

import * as HarnessInstallationGate from "../harness/HarnessInstallationGate.ts";
import * as HarnessInstanceRegistry from "../harness/HarnessInstanceRegistry.ts";
import type { HarnessInstance } from "@xcode/harness-core/server/driver";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as TextGenerationOperations from "@xcode/harness-core/server/textGenerationOperations";
import * as Deferred from "effect/Deferred";

export type {
  BranchNameGenerationInput,
  BranchNameGenerationResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  PrContentGenerationInput,
  PrContentGenerationResult,
  ReviewGuideGenerationInput,
  ReviewGuideGenerationResult,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
  MemoryExtractionInput,
  TranscriptionPostProcessingInput,
  TranscriptionPostProcessingResult,
} from "@xcode/harness-core/server/textGeneration";

export class TextGeneration extends Context.Service<TextGeneration, HarnessTextGeneration>()(
  "xcode/textGeneration/TextGeneration",
) {}

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateReviewGuide"
  | "generateTranscriptionPostProcessing"
  | "extractMemoryFacts"
  | "describeImage"
  | "webSearch";

const resolveInstance = (
  registry: HarnessInstanceRegistry.HarnessInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: HarnessInstanceId,
): Effect.Effect<HarnessInstance["textGeneration"], TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      !instance
        ? Effect.fail(
            new TextGenerationError({
              operation,
              detail: `No provider instance registered for id '${instanceId}'.`,
            }),
          )
        : operation === "describeImage" && !VISION_MODEL_DRIVERS.has(instance.driverKind)
          ? Effect.fail(
              new TextGenerationError({
                operation,
                detail: `'${instanceId}' runs ${instance.driverKind}, which cannot look at images. Choose a Codex or OpenCode vision model.`,
              }),
            )
          : operation === "webSearch" && !WEB_SEARCH_MODEL_DRIVERS.has(instance.driverKind)
            ? Effect.fail(
                new TextGenerationError({
                  operation,
                  detail: `'${instanceId}' runs ${instance.driverKind}, which cannot search the web. Choose a Claude or Codex web search model.`,
                }),
              )
            : Effect.succeed(instance.textGeneration),
    ),
  );

// Text generators only complete prompts; these operations need an agent's tools.
const AGENT_ONLY_OPERATIONS: Partial<Record<TextGenerationOp, string>> = {
  generateReviewGuide:
    "Review guides need a coding agent that can read the checkout. None is ready. Pick Codex or Claude as the review guide model in Settings → Source control & issues.",
  describeImage:
    "Looking at images needs a vision model from a coding agent. None is ready. Choose a Codex or OpenCode vision model.",
  webSearch:
    "Web search needs a coding agent that can search the web. None is ready. Choose a Claude or Codex web search model.",
};

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* HarnessInstanceRegistry.HarnessInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* HarnessInstallationGate.HarnessInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: HarnessTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
  ) {
    const textGenerator = yield* textGenerators.runner(selection.instanceId);
    const rejectedId = selection.instanceId;
    const agentOnlyDetail = AGENT_ONLY_OPERATIONS[operation];
    if (textGenerator !== undefined && agentOnlyDetail === undefined) {
      return yield* invoke(
        TextGenerationOperations.fromRunner("TextGenerator", textGenerator),
        selection,
      );
    }
    const instances = yield* registry.listInstances;
    const snapshots = yield* Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot);
    const investigates = (instanceId: string) =>
      instances.some(
        (instance) => instance.instanceId === instanceId && instance.investigatesCheckout === true,
      );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const selected = snapshots.find((harness) => harness.instanceId === selection.instanceId);
    const selectedDisabled = selected?.enabled === false;
    // An agent-only operation reaches a text generator, and a review guide a non-investigating
    // agent, only through a fallback.
    const cannotRunOperation =
      textGenerator !== undefined ||
      (operation === "generateReviewGuide" &&
        selected !== undefined &&
        !investigates(selected.instanceId));
    // Only a failed probe counts: a pending one is also not installed yet.
    const unusable =
      cannotRunOperation ||
      selectedDisabled ||
      (selected?.enabled === true &&
        (!isHarnessTextGenerationCapable(selected) ||
          selected.models.find((model) => model.slug === selection.model)
            ?.supportsTextGeneration === false ||
          (selected.status === "error" &&
            (!selected.installed || selected.auth.status === "unauthenticated"))));
    if (unusable || exhaustedUsageWindow(selected, now, selection.model)) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Could not read fallback model settings.",
              cause,
            }),
        ),
      );
      const rejected = selection;
      const fallbackWhere = (sameInstance: boolean) =>
        fallbackTextGenerationModelSelection(
          settings.harnessInstances,
          (instanceId, driver, model) => {
            const harness = snapshots.find((candidate) => candidate.instanceId === instanceId);
            return (
              (sameInstance ? model !== rejected.model : instanceId !== rejected.instanceId) &&
              harness?.enabled === true &&
              resolveProjectHarnessInstanceEnabled(settings, projectId ?? null, instanceId) &&
              harness.installed &&
              harness.auth.status !== "unauthenticated" &&
              harness.status !== "error" &&
              isHarnessAvailable(harness) &&
              isHarnessTextGenerationCapable(harness) &&
              harness.models.find((candidate) => candidate.slug === model)
                ?.supportsTextGeneration !== false &&
              (operation !== "generateReviewGuide" || investigates(instanceId)) &&
              (operation !== "describeImage" || VISION_MODEL_DRIVERS.has(driver)) &&
              (operation !== "webSearch" || WEB_SEARCH_MODEL_DRIVERS.has(driver)) &&
              !exhaustedUsageWindow(harness, now, model)
            );
          },
          { defaultModelSelection: settings.defaultModelSelection },
        );
      // Another instance first; the rejected instance's other models only when none qualifies.
      selection = fallbackWhere(false) ?? fallbackWhere(true) ?? selection;
    }
    if (
      agentOnlyDetail !== undefined &&
      cannotRunOperation &&
      selection.instanceId === rejectedId
    ) {
      return yield* new TextGenerationError({ operation, detail: agentOnlyDetail });
    }
    if (selectedDisabled && selection.instanceId === selected.instanceId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "No text generation provider is available. Enable a provider that can generate text in Settings → Providers.",
      });
    }
    return yield* installationGate.execute(
      selection.instanceId,
      resolveInstance(registry, operation, selection.instanceId).pipe(
        Effect.flatMap((service) => invoke(service, selection)),
      ),
    );
  });
  return TextGeneration.of({
    extractMemoryFacts: Effect.fn("TextGeneration.extractMemoryFacts")(function* (input) {
      const textGenerator = yield* textGenerators.runner(input.modelSelection.instanceId);
      const service =
        textGenerator !== undefined
          ? TextGenerationOperations.fromRunner("TextGenerator", textGenerator)
          : yield* resolveInstance(registry, "extractMemoryFacts", input.modelSelection.instanceId);
      return yield* service.extractMemoryFacts(input);
    }),
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate(
        "generateCommitMessage",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateCommitMessage({ ...input, modelSelection }),
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate(
        "generatePrContent",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generatePrContent({ ...input, modelSelection }),
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function* (input) {
      // The harness starts its own limit only once the installation gate lets the call in, so the
      // wait for a harness update needs one too.
      const admitted = yield* Deferred.make<void>();
      const admissionTimeout = Deferred.await(admitted).pipe(
        TextGenerationOperations.timeoutResponse({
          operation: "generateBranchName",
          responseTimeout: input.responseTimeout,
        }),
        Effect.andThen(Effect.never),
      );
      return yield* generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) =>
          Deferred.succeed(admitted, undefined).pipe(
            Effect.andThen(service.generateBranchName({ ...input, modelSelection })),
          ),
      ).pipe(Effect.raceFirst(admissionTimeout));
    }),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(function (input) {
      return generate(
        "generateReviewGuide",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateReviewGuide({ ...input, modelSelection }),
      );
    }),
    generateTranscriptionPostProcessing: Effect.fn(
      "TextGeneration.generateTranscriptionPostProcessing",
    )(function (input) {
      return generate(
        "generateTranscriptionPostProcessing",
        input.modelSelection,
        null,
        (service, modelSelection) =>
          service.generateTranscriptionPostProcessing({ ...input, modelSelection }),
      );
    }),
    describeImage: Effect.fn("TextGeneration.describeImage")(function (input) {
      return generate("describeImage", input.modelSelection, null, (service, modelSelection) =>
        service.describeImage({ ...input, modelSelection }),
      );
    }),
    webSearch: Effect.fn("TextGeneration.webSearch")(function (input) {
      return generate("webSearch", input.modelSelection, null, (service, modelSelection) =>
        service.webSearch({ ...input, modelSelection }),
      );
    }),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function (input) {
      return generate(
        "generateThreadTitle",
        input.modelSelection,
        input.projectId,
        (textGeneration, modelSelection) =>
          Effect.gen(function* () {
            const linkedContext =
              input.linkedContext ??
              (yield* ThreadTitleLinks.resolveThreadTitleLinks(input).pipe(
                Effect.provideService(
                  SourceControlProviderRegistry.SourceControlProviderRegistry,
                  sourceControl,
                ),
              ));
            return yield* textGeneration.generateThreadTitle({
              ...input,
              linkedContext,
              modelSelection,
            });
          }),
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
