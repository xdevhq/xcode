import { runAtomCommand } from "@xcode/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  HarnessInstanceId,
  ServerHarness,
  ServerHarnessModel,
  ServerSettings,
  TextGeneratorConfig,
  TextGeneratorModel,
} from "@xcode/contracts";
import { getMessages, useMessages } from "gt-react";
import { AsyncResult } from "effect/reactivity";
import {
  deriveHarnessInstanceEntries,
  type HarnessInstanceEntry,
  harnessInstanceEntriesFor,
} from "./harnessInstances";
import type { MessageResolver } from "./i18n/messages";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { formatEnvironmentQueryError } from "./state/query";
import { serverEnvironment } from "./state/server";
import {
  createTextGeneratorModelAtoms,
  textGeneratorBrand,
  textGeneratorDisplayName,
  textGeneratorModelsKey,
} from "@xcode/client-runtime/text-generators";

const textGeneratorModels = createTextGeneratorModelAtoms(
  serverEnvironment.listTextGeneratorModels,
);

/** Has open pickers ask the server again, as after a saved key changed. */
export const rereadTextGeneratorModels = (environmentId: EnvironmentId, id: HarnessInstanceId) =>
  textGeneratorModels.reread(appAtomRegistry, environmentId, id);

/**
 * Asks the API for its model list again, skipping the server's cache, then has open pickers
 * read it. Resolves to the model count, or the error to show.
 */
export async function refreshTextGeneratorModels(
  environmentId: EnvironmentId,
  id: HarnessInstanceId,
): Promise<{ readonly count: number } | { readonly error: string }> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.listTextGeneratorModels,
    { environmentId, input: { id, refresh: true } },
    { reportFailure: false },
  );
  rereadTextGeneratorModels(environmentId, id);
  return result._tag === "Success"
    ? { count: result.value.models.length }
    : { error: formatEnvironmentQueryError(result.cause, await getMessages()) };
}

/** Lists the models unsaved settings reach, to check them before saving. */
export async function checkTextGeneratorConfig(
  environmentId: EnvironmentId,
  id: HarnessInstanceId,
  config: TextGeneratorConfig,
): Promise<{ readonly models: ReadonlyArray<TextGeneratorModel> } | { readonly error: string }> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.listTextGeneratorModels,
    { environmentId, input: { id, config } },
    { reportFailure: false },
  );
  return result._tag === "Success"
    ? { models: result.value.models }
    : { error: formatEnvironmentQueryError(result.cause, await getMessages()) };
}

/**
 * Has a saved generator's model answer a tiny prompt. Some APIs list models without checking the
 * key, so only this proves the key, endpoint, and model together. Resolves to the error, if any.
 */
export async function testTextGeneratorModel(
  environmentId: EnvironmentId,
  id: HarnessInstanceId,
  model: string,
): Promise<string | null> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.listTextGeneratorModels,
    { environmentId, input: { id, test: true, model } },
    { reportFailure: false },
  );
  return result._tag === "Success"
    ? null
    : formatEnvironmentQueryError(result.cause, await getMessages());
}

/** A saved text generator's model list, shared with the pickers. */
export function useTextGeneratorModels(
  environmentId: EnvironmentId,
  id: HarnessInstanceId,
  config: TextGeneratorConfig,
): AsyncResult.AsyncResult<ReadonlyArray<TextGeneratorModel>, unknown> {
  return useAtomValue(
    textGeneratorModels.modelsAtom(textGeneratorModelsKey(environmentId, id, config)),
  );
}

function toHarnessModel(model: TextGeneratorModel, provider: string): ServerHarnessModel {
  return { slug: model.id, name: model.name, provider, isCustom: false, capabilities: null };
}

/** Picker stand-in for a text generator. It never leaves the settings pickers. */
function textGeneratorSnapshot(
  id: HarnessInstanceId,
  config: TextGeneratorConfig,
  result: AsyncResult.AsyncResult<ReadonlyArray<TextGeneratorModel>, unknown>,
  selectedModels: ReadonlyArray<string>,
  resolve: MessageResolver,
): ServerHarness {
  const provider = textGeneratorBrand(config);
  const discovered = AsyncResult.isSuccess(result)
    ? result.value.map((model) => toHarnessModel(model, provider))
    : [];
  const missing = [...new Set(selectedModels)]
    .filter((slug) => !discovered.some((model) => model.slug === slug))
    .map((slug): ServerHarnessModel => ({
      slug,
      name: slug,
      provider,
      isCustom: false,
      capabilities: null,
    }));
  const failure =
    result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, resolve) : undefined;
  return {
    instanceId: id,
    driver: textGeneratorBrand(config),
    displayName: textGeneratorDisplayName(config, resolve),
    supportsTextGeneration: true,
    enabled: config.enabled,
    installed: true,
    version: null,
    status: failure === undefined ? "ready" : "error",
    ...(failure === undefined ? {} : { message: failure }),
    auth: { status: "unknown" },
    checkedAt: new Date(0).toISOString(),
    models: [...discovered, ...missing],
    slashCommands: [],
    skills: [],
  };
}

/**
 * The environment's text generation providers plus its enabled text generators, for the pickers
 * that may write text. Text generators replace a provider instance with the same id, as the
 * server does. Selections listed in `selections` keep their model while the list loads.
 */
export function useTextGenerationTargets(input: {
  readonly environmentId: EnvironmentId | null;
  readonly settings: Pick<
    ServerSettings,
    "harnessInstances" | "projectSettingsOverrides" | "textGenerators"
  >;
  readonly harnesses: ReadonlyArray<ServerHarness>;
  readonly projectId: ProjectId | null;
  readonly selections: ReadonlyArray<ModelSelection | null | undefined>;
}): {
  readonly harnesses: ReadonlyArray<ServerHarness>;
  readonly entries: ReadonlyArray<HarnessInstanceEntry>;
} {
  const { environmentId, settings } = input;
  const resolve = useMessages();
  const generators =
    environmentId === null
      ? []
      : (Object.entries(settings.textGenerators) as Array<[HarnessInstanceId, TextGeneratorConfig]>)
          .filter(([, config]) => config.enabled)
          .map(([id, config]) => ({
            id,
            config,
            key: textGeneratorModelsKey(environmentId, id, config),
          }));
  const results = useAtomValue(
    textGeneratorModels.catalogAtom(JSON.stringify(generators.map((generator) => generator.key))),
  );
  const generatorHarnesses = generators.map(({ id, config }, index) =>
    textGeneratorSnapshot(
      id,
      config,
      results[index] ?? AsyncResult.initial(),
      input.selections.flatMap((selection) =>
        selection?.instanceId === id && selection.model ? [selection.model] : [],
      ),
      resolve,
    ),
  );
  const harnesses = input.harnesses.filter(
    (harness) => !Object.hasOwn(settings.textGenerators, harness.instanceId),
  );
  return {
    harnesses: [...harnesses, ...generatorHarnesses],
    // Project provider overrides do not apply to text generators, so their entries skip them.
    entries: [
      ...harnessInstanceEntriesFor(harnesses, settings, input.projectId),
      ...deriveHarnessInstanceEntries(generatorHarnesses),
    ],
  };
}
