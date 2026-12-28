import {
  McpCatalogNameConflictError,
  McpCatalogHarnessLimitExceededError,
  type McpCatalogDefinition,
  type McpCatalogOverride,
  type McpCatalogScope,
  type HarnessInstanceId,
  type ResolvedMcpCatalogEntry,
} from "@xcode/contracts";

export type HarnessSessionMcpCatalogMode = "live" | "restart-required" | "unsupported";

export interface ResolveProjectCatalogInput {
  readonly globalDefinitions: ReadonlyArray<McpCatalogDefinition>;
  readonly projectDefinitions: ReadonlyArray<McpCatalogDefinition>;
  readonly projectOverrides: ReadonlyArray<McpCatalogOverride>;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly harnessCapability: HarnessSessionMcpCatalogMode;
}

export interface CatalogBaselineInput {
  readonly globalDefinitions: ReadonlyArray<McpCatalogDefinition>;
  readonly projectDefinitions: ReadonlyArray<McpCatalogDefinition>;
  readonly projectOverrides: ReadonlyArray<McpCatalogOverride>;
  readonly projectId: string;
}

export interface ResolveSessionCatalogInput {
  /** The fully materialized desired state. Preferred for durable sessions. */
  readonly desired?: ReadonlyArray<McpCatalogDefinition>;
  /** Legacy inputs retained for callers that still compose an old snapshot. */
  readonly baseline?: ReadonlyArray<McpCatalogDefinition>;
  readonly sessionDefinitions?: ReadonlyArray<McpCatalogDefinition>;
  readonly sessionOverrides?: ReadonlyArray<McpCatalogOverride>;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly harnessCapability: HarnessSessionMcpCatalogMode;
}

export type CatalogValidationDefinition = Pick<
  McpCatalogDefinition,
  | "logicalServerId"
  | "scope"
  | "scopeId"
  | "name"
  | "enabled"
  | "harnessInstanceIds"
  | "allHarnesses"
>;

export type CatalogValidationOverride = Pick<
  McpCatalogOverride,
  "targetId" | "enabled" | "name" | "harnessInstanceIds" | "allHarnesses"
>;

export interface ValidateEffectiveCatalogInput {
  readonly definitions: ReadonlyArray<CatalogValidationDefinition>;
  /** Omit to validate every provider assigned to an enabled definition. */
  readonly harnessInstanceIds?: ReadonlyArray<HarnessInstanceId>;
}

export const foldName = (name: string): string => name.toLocaleLowerCase();

/** An override that names providers replaces the whole selection, the all-harnesses flag included. */
const harnessSelection = (
  override: Pick<McpCatalogOverride, "harnessInstanceIds" | "allHarnesses">,
) =>
  override.harnessInstanceIds === undefined && override.allHarnesses === undefined
    ? {}
    : {
        ...(override.harnessInstanceIds === undefined
          ? {}
          : { harnessInstanceIds: override.harnessInstanceIds }),
        allHarnesses: override.allHarnesses === true,
      };

/** Stands in for providers no definition names, so all-harness definitions are still validated. */
const ANY_HARNESS = "*" as HarnessInstanceId;

const applyOverride = (
  definition: McpCatalogDefinition,
  override: McpCatalogOverride,
): McpCatalogDefinition => ({
  ...definition,
  ...(override.enabled === undefined ? {} : { enabled: override.enabled }),
  ...(override.name === undefined ? {} : { name: override.name }),
  ...harnessSelection(override),
  ...(override.transport === undefined
    ? {}
    : {
        transport: override.transport,
        definitionId: override.transportDefinitionId!,
      }),
});

const applyOverrides = (
  definitions: ReadonlyArray<McpCatalogDefinition>,
  overrides: ReadonlyArray<McpCatalogOverride>,
): ReadonlyArray<McpCatalogDefinition> => {
  const latest = new Map<string, McpCatalogOverride>();
  for (const override of overrides) latest.set(String(override.targetId), override);
  return definitions.map((definition) => {
    const override = latest.get(String(definition.logicalServerId));
    return override === undefined || definition.managed === true
      ? definition
      : applyOverride(definition, override);
  });
};

const selectForHarness = <A extends CatalogValidationDefinition>(
  definitions: ReadonlyArray<A>,
  harnessInstanceId: HarnessInstanceId,
): ReadonlyArray<A> =>
  definitions.filter(
    (definition) =>
      definition.enabled &&
      (definition.allHarnesses === true ||
        definition.harnessInstanceIds.includes(harnessInstanceId)),
  );

const conflictsFor = (
  definitions: ReadonlyArray<CatalogValidationDefinition>,
  harnessInstanceId: HarnessInstanceId,
): ReadonlyArray<CatalogValidationDefinition> => {
  const byName = new Map<string, CatalogValidationDefinition[]>();
  for (const definition of selectForHarness(definitions, harnessInstanceId)) {
    const key = foldName(definition.name);
    const values = byName.get(key) ?? [];
    values.push(definition);
    byName.set(key, values);
  }
  return [...byName.values()].filter((values) => values.length > 1).flat();
};

/** Validate the harness-facing topology without reading credentials or runtime state. */
export const validateEffectiveCatalog = (input: ValidateEffectiveCatalogInput): void => {
  const harnessInstanceIds = input.harnessInstanceIds ?? [
    ...new Set(input.definitions.flatMap((definition) => definition.harnessInstanceIds)),
    ...(input.definitions.some((definition) => definition.allHarnesses === true)
      ? [ANY_HARNESS]
      : []),
  ];
  for (const harnessInstanceId of harnessInstanceIds) {
    const conflicts = conflictsFor(input.definitions, harnessInstanceId);
    if (conflicts.length > 0) {
      throw new McpCatalogNameConflictError({
        conflicts: conflicts.map((definition) => ({
          logicalServerId: definition.logicalServerId,
          name: definition.name,
          scope: definition.scope,
          scopeId: definition.scopeId,
          harnessInstanceIds: definition.harnessInstanceIds,
        })),
      });
    }
    const enabledCount = selectForHarness(input.definitions, harnessInstanceId).length;
    if (enabledCount > 50) {
      throw new McpCatalogHarnessLimitExceededError({
        harnessInstanceId,
        limit: 50,
      });
    }
  }
};

const toEntries = (
  definitions: ReadonlyArray<McpCatalogDefinition>,
  harnessInstanceId: HarnessInstanceId,
): ReadonlyArray<ResolvedMcpCatalogEntry> =>
  selectForHarness(definitions, harnessInstanceId).map((definition) => ({
    logicalServerId: definition.logicalServerId,
    transportDefinitionId: definition.definitionId,
    name: definition.name,
    transport: definition.transport,
    harnessInstanceId,
    scope: definition.scope,
    scopeId: definition.scopeId,
  }));

const resolve = (
  definitions: ReadonlyArray<McpCatalogDefinition>,
  harnessInstanceId: HarnessInstanceId,
  harnessCapability: HarnessSessionMcpCatalogMode,
): ReadonlyArray<ResolvedMcpCatalogEntry> => {
  if (harnessCapability === "unsupported") return [];

  validateEffectiveCatalog({ definitions, harnessInstanceIds: [harnessInstanceId] });

  const entries = toEntries(definitions, harnessInstanceId);
  return entries;
};

const scopeDefinitions = (
  definitions: ReadonlyArray<McpCatalogDefinition>,
  scope: McpCatalogScope,
): ReadonlyArray<McpCatalogDefinition> =>
  definitions.filter((definition) => definition.scope === scope);

/** Capture the global/project state that a new catalog session should start with. */
export const catalogBaselineForProject = (input: CatalogBaselineInput) => [
  ...applyOverrides(
    scopeDefinitions(input.globalDefinitions, "global"),
    input.projectOverrides
      .filter((entry) => entry.scopeId === input.projectId)
      .map((entry) => entry),
  ),
  ...input.projectDefinitions.filter(
    (definition) => definition.scope === "project" && definition.scopeId === input.projectId,
  ),
];

/** Resolve global defaults, project overrides, and project-local definitions. */
export const resolveProjectCatalog = (
  input: ResolveProjectCatalogInput,
): ReadonlyArray<ResolvedMcpCatalogEntry> => {
  const global = applyOverrides(
    scopeDefinitions(input.globalDefinitions, "global"),
    input.projectOverrides,
  );
  const projectLocal = scopeDefinitions(input.projectDefinitions, "project");
  return resolve([...global, ...projectLocal], input.harnessInstanceId, input.harnessCapability);
};

/** Resolve a logical session against its current desired snapshot. */
export const resolveSessionCatalog = (
  input: ResolveSessionCatalogInput,
): ReadonlyArray<ResolvedMcpCatalogEntry> => {
  const desired =
    input.desired ??
    applyOverrides(input.baseline ?? [], input.sessionOverrides ?? []).concat(
      scopeDefinitions(input.sessionDefinitions ?? [], "session"),
    );
  return resolve(desired, input.harnessInstanceId, input.harnessCapability);
};

export const applyMcpCatalogOverrides = applyOverrides;
