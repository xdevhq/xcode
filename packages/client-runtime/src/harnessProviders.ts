import type { ServerHarnessProvider } from "@xcode/contracts";

export interface ProviderGroup<Model> {
  readonly provider: ServerHarnessProvider;
  readonly models: ReadonlyArray<Model>;
}

/**
 * Splits a provider's models into the ones outside any provider, such as
 * "Default", and one group per provider in the provider's order. A
 * signed-out provider keeps its group, with no models.
 */
export function groupModelsByProvider<Model>(
  models: ReadonlyArray<Model>,
  providers: ReadonlyArray<ServerHarnessProvider>,
  providerOf: (model: Model) => string | undefined,
): {
  readonly ungrouped: ReadonlyArray<Model>;
  readonly groups: ReadonlyArray<ProviderGroup<Model>>;
} {
  const names = new Set(providers.map((provider) => provider.name));
  return {
    ungrouped: models.filter((model) => !names.has(providerOf(model) ?? "")),
    groups: providers.map((provider) => ({
      provider,
      models: models.filter((model) => providerOf(model) === provider.name),
    })),
  };
}
