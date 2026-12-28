// oxlint-disable-next-line effecttsgo/node-builtin-import -- Client settings projection stays synchronous.
import * as NodeCrypto from "node:crypto";
import {
  DEFAULT_SERVER_SETTINGS,
  type McpServerName,
  type McpServerProjectOverride,
  ModelSelection,
  ProjectId,
  ProjectScript,
  HARNESS_DISPLAY_NAMES,
  keepUnknownOverrideKeys,
  ProjectSettingsOverrides,
  type HarnessInstanceConfig,
  type HarnessInstanceMutation,
  defaultInstanceIdForDriver,
  isHarnessDriverKind,
  HarnessDriverKind,
  HarnessInstanceId,
  resolveHarnessInstanceEnabled,
  ResponseStreamingMode,
  ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
  type ManagedPolicySummary,
  globalIdleCompaction,
  isSecretReference,
  type SecretReference,
  type ImessageNotificationChannel,
  withIdleCompaction,
} from "@xcode/contracts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Effect from "effect/Effect";
import * as NodeSqliteClient from "@xcode/shared/nodeSqliteClient";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { writeFileStringAtomically } from "@xcode/shared/atomicWrite";
import { redactConfiguredUrl } from "@xcode/shared/httpObservability";
import { resolveSymlinkTarget } from "@xcode/shared/symlink";
import { isAgentMcpServerOff } from "@xcode/shared/agentTools";
import * as ServerConfig from "./config.ts";
import { type DeepPartial, deepMerge } from "@xcode/shared/Struct";
import { fromJsonStringPretty, fromLenientJson } from "@xcode/shared/schemaJson";
import {
  applyServerSettingsPatch,
  setProjectMcpServer,
  deriveLegacyProjectOverrides,
  fallbackTextGenerationModelSelection,
  isModelSelectionHarnessEnabled,
} from "@xcode/shared/serverSettings";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import { secretProviderDefinitions } from "./secrets/secretProviderDefinitions.ts";
import { watchDirectoryReplacements } from "./watchDirectoryReplacements.ts";
import {
  readSecretFieldValues,
  sourceControlHostSecretName,
} from "./sourceControl/sourceControlHostSecrets.ts";
import {
  forgetMissingMcpServerSecrets,
  materializeMcpServerSecrets,
  mcpServerSecretNames,
  planMcpServerSecrets,
  redactMcpServerSecrets,
} from "./mcpServerSecrets.ts";
import {
  mapSettingsSecrets,
  mapSettingsSecretValues,
  NOTIFICATION_SIGNING_KEY_PREFIX,
  withoutRemovedSecretProviderReferences,
  withoutRedirectedSecrets,
  SECRET_REDACTED,
  type SettingsSecret,
} from "./settingsSecrets.ts";

export {
  resolveReviewGuideModelSelection,
  resolveSourceControlWriterModelSelection,
} from "@xcode/shared/serverSettings";

const encodeServerSettings = Schema.encodeEffect(ServerSettings);
const encodeSparseServerSettings = Schema.encodeUnknownEffect(ServerSettings);
const encodeServerSettingsJson = Schema.encodeUnknownEffect(fromJsonStringPretty(ServerSettings));
const encodeUnknownJson = Schema.encodeUnknownEffect(fromJsonStringPretty(Schema.Unknown));
const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Conflicting flags resolve to false to preserve user disables.
const normalizeHarnessInstances = (settings: ServerSettings): ServerSettings => {
  let changed = false;
  const harnessInstances: Record<string, HarnessInstanceConfig> = {};
  for (const [instanceId, instance] of Object.entries(settings.harnessInstances)) {
    const config = instance.config;
    // Leave malformed flags for driver schema validation rather than silently repairing them.
    if (
      config === null ||
      typeof config !== "object" ||
      Array.isArray(config) ||
      typeof (config as { readonly enabled?: unknown }).enabled !== "boolean"
    ) {
      harnessInstances[instanceId] = instance;
      continue;
    }
    const { enabled: configEnabled, ...restConfig } = config as Record<string, unknown> & {
      readonly enabled: boolean;
    };
    const resolved =
      instance.enabled === false || configEnabled === false
        ? false
        : (instance.enabled ?? configEnabled);
    changed = true;
    harnessInstances[instanceId] = {
      ...instance,
      enabled: resolved,
      config: restConfig,
    } satisfies HarnessInstanceConfig;
  }
  if (!changed) {
    return settings;
  }
  return {
    ...settings,
    harnessInstances: harnessInstances as ServerSettings["harnessInstances"],
  };
};

// Older builds named these providers "Cursor" and "Grok". The flag is saved with the next write,
// so the rename happens once and users can pick those names again.
function migrateHarnessDisplayNames(settings: ServerSettings): ServerSettings {
  if (settings.harnessDisplayNamesMigrated) return settings;
  const harnessInstances = Object.fromEntries(
    Object.entries(settings.harnessInstances).map(([instanceId, instance]) => [
      instanceId,
      (instance.driver === "cursor" && instance.displayName === "Cursor") ||
      (instance.driver === "grok" && instance.displayName === "Grok")
        ? {
            ...instance,
            displayName: HARNESS_DISPLAY_NAMES[instance.driver] ?? instance.displayName,
          }
        : instance,
    ]),
  );
  return { ...settings, harnessInstances, harnessDisplayNamesMigrated: true };
}

const normalizeServerSettings = (
  settings: ServerSettings,
): Effect.Effect<ServerSettings, ServerSettingsError> =>
  encodeServerSettings(settings).pipe(
    Effect.flatMap(decodeServerSettings),
    Effect.map(normalizeHarnessInstances),
    Effect.map((next) => withIdleCompaction(next, globalIdleCompaction(next))),
    Effect.map((next) => ({ ...next, ...deriveLegacyProjectOverrides(next) })),
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath: "<memory>",
          operation: "normalize",
          cause,
        }),
    ),
  );

export interface SettingsClient {
  readonly automationEventSchedules?: boolean;
  readonly secretReferences: boolean;
  readonly genericWebhookDestinations?: boolean;
  readonly httpUsageLimitSources?: boolean;
  readonly commandUsageLimitSources?: boolean;
}

// Older clients reject the whole settings payload on a source kind they cannot decode.
function usageLimitSourceKindsFor(client: SettingsClient): ReadonlySet<string> {
  return new Set([
    "cliproxy",
    ...(client.httpUsageLimitSources ? ["http"] : []),
    ...(client.httpUsageLimitSources && client.commandUsageLimitSources ? ["command"] : []),
  ]);
}

// Key the revision so it changes with credential rotation without exposing a guessable hash.
const notificationRevisionKey = NodeCrypto.randomBytes(32);
function notificationRevision(settings: ServerSettings): string {
  const destinations = settings.externalNotifications.destinations.map((entry) => [
    entry.id,
    entry.name,
    entry.kind,
    entry.enabled,
    entry.events,
    entry.webhookUrl,
    entry.signingKey,
  ]);
  return NodeCrypto.createHmac("sha256", notificationRevisionKey)
    .update(JSON.stringify(destinations))
    .digest("base64url");
}

function checkNotificationRevision(
  settings: ServerSettings,
  expected: string,
  settingsPath: string,
) {
  return notificationRevision(settings) === expected
    ? Effect.void
    : Effect.fail(
        new ServerSettingsError({ settingsPath, operation: "stale-notification-destinations" }),
      );
}

function imessageRevision(channel: ImessageNotificationChannel | undefined): string {
  return NodeCrypto.createHmac("sha256", notificationRevisionKey)
    .update(
      JSON.stringify(
        channel === undefined
          ? null
          : [
              channel.url,
              channel.account,
              channel.enabled,
              channel.agentAccess,
              channel.recipients,
              channel.apiKey ?? "",
              channel.signingSecret ?? "",
            ],
      ),
    )
    .digest("base64url");
}

function checkImessageRevision(settings: ServerSettings, expected: string, settingsPath: string) {
  return imessageRevision(settings.notificationChannels?.imessage) === expected
    ? Effect.void
    : Effect.fail(
        new ServerSettingsError({ settingsPath, operation: "stale-notification-channels" }),
      );
}

function clientImessageChannel(channel: ImessageNotificationChannel): ImessageNotificationChannel {
  const { apiKey, signingSecret, webhookToken: _webhookToken, ...config } = channel;
  return {
    ...config,
    apiKeyConfigured: Boolean(apiKey),
    signingSecretConfigured: Boolean(signingSecret),
    revision: imessageRevision(channel),
  };
}

export function redactServerSettingsForClient(
  settings: ServerSettings,
  client: SettingsClient,
): ServerSettings {
  const redacted = mapSettingsSecrets(settings, (secret) =>
    secret.sensitive
      ? { value: "", redacted: secret.redacted || secret.value.length > 0 }
      : { value: secret.value, redacted: false },
  );
  // Older clients decode secret fields as strings and fail on a reference, so they see a saved secret.
  const shaped = client.secretReferences
    ? redacted
    : mapSettingsSecretValues(redacted, (value) =>
        isSecretReference(value) ? SECRET_REDACTED : value,
      );
  const imessage = settings.notificationChannels?.imessage;
  return redactMcpServerSecrets({
    ...shaped,
    observability: mapObservabilityUrls(shaped.observability, redactConfiguredUrl),
    secretProviders: withoutUnknownSecretProviderConfigs(shaped),
    usageLimitSources: Object.fromEntries(
      Object.entries(shaped.usageLimitSources).filter(([, source]) =>
        usageLimitSourceKindsFor(client).has(source.kind),
      ),
    ),
    ...(imessage === undefined
      ? {}
      : { notificationChannels: { imessage: clientImessageChannel(imessage) } }),
    externalNotifications:
      client.genericWebhookDestinations === false
        ? {
            destinations: shaped.externalNotifications.destinations.filter(
              (destination) => destination.kind === "home-assistant",
            ),
          }
        : client.genericWebhookDestinations === true
          ? { ...shaped.externalNotifications, revision: notificationRevision(settings) }
          : shaped.externalNotifications,
  });
}

const mapObservabilityUrls = (
  observability: ServerSettings["observability"],
  f: (url: string, key: keyof ServerSettings["observability"]) => string,
): ServerSettings["observability"] => ({
  otlpTracesUrl: f(observability.otlpTracesUrl, "otlpTracesUrl"),
  otlpMetricsUrl: f(observability.otlpMetricsUrl, "otlpMetricsUrl"),
  otlpLogsUrl: f(observability.otlpLogsUrl, "otlpLogsUrl"),
});

/** A client shown a saved OTLP URL redacted can send that form back; it keeps the saved URL. */
function withEchoedObservabilityUrls(
  current: ServerSettings,
  next: ServerSettings,
): ServerSettings {
  return {
    ...next,
    observability: mapObservabilityUrls(next.observability, (url, key) => {
      const saved = current.observability[key];
      return url !== saved && url === redactConfiguredUrl(saved) ? saved : url;
    }),
  };
}

function applySettingsPatchForClient(
  current: ServerSettings,
  patch: ServerSettingsPatch,
  client?: SettingsClient,
): ServerSettings {
  const { notificationChannels, ...otherPatch } = patch;
  const imessagePatch = notificationChannels?.imessage;
  const patched = applyServerSettingsPatch(current, otherPatch);
  const updated =
    imessagePatch === undefined
      ? patched
      : {
          ...patched,
          notificationChannels: {
            imessage: applyImessagePatch(current.notificationChannels?.imessage, imessagePatch),
          },
        };
  if (patch.externalNotifications?.destinations === undefined) return updated;

  const previous = current.externalNotifications.destinations;
  const previousById = new Map(previous.map((entry) => [entry.id, entry]));
  const legacy = client?.genericWebhookDestinations === false;
  const destinations = updated.externalNotifications.destinations
    .filter(({ kind }) => !legacy || kind === "home-assistant")
    .map((entry) => {
      const saved = previousById.get(entry.id);
      const matching = !legacy || saved?.kind === "home-assistant" ? saved : undefined;
      const signingKey = (legacy ? undefined : entry.signingKey) ?? matching?.signingKey;
      const events = legacy ? matching?.events : entry.events;
      const { signingKey: _signingKey, events: _events, ...destination } = entry;
      return {
        ...destination,
        webhookUrl:
          !legacy && entry.webhookUrl === SECRET_REDACTED
            ? (matching?.webhookUrl ?? "")
            : entry.webhookUrl,
        ...(events === undefined ? {} : { events }),
        ...(signingKey === undefined ? {} : { signingKey }),
      };
    });
  return {
    ...updated,
    externalNotifications: {
      destinations: legacy
        ? [...destinations, ...previous.filter(({ kind }) => kind === "generic-webhook")]
        : destinations,
    },
  };
}

type ImessagePatch = NonNullable<
  NonNullable<ServerSettingsPatch["notificationChannels"]>["imessage"]
>;

function applyImessagePatch(
  current: ImessageNotificationChannel | undefined,
  patch: ImessagePatch,
): ImessageNotificationChannel {
  const { url, account, enabled, agentAccess } = patch;
  const savedRecipients = new Map(
    current?.recipients.map((recipient) => [recipient.chatId, recipient]),
  );
  const recipients = patch.recipients.map((recipient) => {
    const saved = savedRecipients.get(recipient.chatId);
    const allowedReplySenders = recipient.allowedReplySenders ?? saved?.allowedReplySenders;
    const approvalSenders = recipient.approvalSenders ?? saved?.approvalSenders;
    const projectIds = recipient.projectIds ?? saved?.projectIds;
    const repoMergeAlerts = recipient.repoMergeAlerts ?? saved?.repoMergeAlerts;
    return {
      ...recipient,
      ...(allowedReplySenders === undefined ? {} : { allowedReplySenders }),
      ...(approvalSenders === undefined ? {} : { approvalSenders }),
      ...(projectIds === undefined ? {} : { projectIds }),
      ...(repoMergeAlerts === undefined ? {} : { repoMergeAlerts }),
    };
  });
  const apiKey = patch.apiKey ?? current?.apiKey;
  const signingSecret = patch.signingSecret ?? current?.signingSecret;
  const webhookToken = current?.webhookToken;
  return {
    url,
    account,
    enabled,
    agentAccess,
    recipients,
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(signingSecret === undefined ? {} : { signingSecret }),
    ...(webhookToken === undefined ? {} : { webhookToken }),
  };
}

function updateImessageWebhookToken(
  current: ServerSettings,
  rotate: boolean,
  settingsPath: string,
) {
  const imessage = current.notificationChannels?.imessage;
  if (imessage === undefined) {
    return Effect.fail(
      new ServerSettingsError({ settingsPath, operation: "unconfigured-notification-channel" }),
    );
  }
  if (!rotate && imessage.webhookToken) return Effect.succeed(current);
  return Effect.sync(() => ({
    ...current,
    notificationChannels: {
      imessage: { ...imessage, webhookToken: NodeCrypto.randomBytes(32).toString("base64url") },
    },
  }));
}

function readImessageWebhookToken(settings: ServerSettings, settingsPath: string) {
  const token = settings.notificationChannels?.imessage?.webhookToken;
  return token && /^[A-Za-z0-9_-]{43}$/.test(token)
    ? Effect.succeed(token)
    : Effect.fail(new ServerSettingsError({ settingsPath, operation: "read-secret" }));
}

/** A client shown a reference as a saved secret sends that marker back; it keeps the reference. */
function withEchoedSecretReferences(current: ServerSettings, next: ServerSettings): ServerSettings {
  const references = new Map<string, SecretReference>();
  mapSettingsSecretValues(current, (value, secretName) => {
    if (isSecretReference(value)) references.set(secretName, value);
    return value;
  });
  if (references.size === 0) return next;
  return mapSettingsSecretValues(next, (value, secretName) =>
    value === SECRET_REDACTED ? (references.get(secretName) ?? value) : value,
  );
}

// A newer kind's config may hold credentials this build cannot recognize, so it never leaves the server.
function withoutUnknownSecretProviderConfigs(
  settings: ServerSettings,
): ServerSettings["secretProviders"] {
  return Object.fromEntries(
    Object.entries(settings.secretProviders).map(([id, entry]) => {
      if (secretProviderConfigGuards.has(entry.kind)) return [id, entry];
      const { config: _config, ...envelope } = entry;
      return [id, envelope];
    }),
  ) as ServerSettings["secretProviders"];
}

export function applyHarnessInstanceMutation(
  settings: ServerSettings,
  mutation: HarnessInstanceMutation,
): ServerSettings {
  const harnessInstances = { ...settings.harnessInstances };
  if (mutation.operation === "upsert" || mutation.operation === "create") {
    harnessInstances[mutation.instanceId] = mutation.instance;
    return { ...settings, harnessInstances };
  }
  const driver = harnessInstances[mutation.instanceId]?.driver;
  delete harnessInstances[mutation.instanceId];
  // Resetting a built-in default keeps its per-project switches; a custom id may be reused.
  if (driver === undefined || mutation.instanceId === defaultInstanceIdForDriver(driver)) {
    return { ...settings, harnessInstances };
  }
  // A new instance given the same id must not inherit anything that named the removed one.
  const names = (selection: ModelSelection | null | undefined) =>
    selection?.instanceId === mutation.instanceId;
  const projectSettingsOverrides = { ...settings.projectSettingsOverrides };
  for (const [projectId, entry] of Object.entries(settings.projectSettingsOverrides)) {
    if (entry === undefined) continue;
    const next = { ...entry };
    if (next.harnessInstances?.[mutation.instanceId] !== undefined) {
      const { [mutation.instanceId]: _removed, ...others } = next.harnessInstances;
      next.harnessInstances = others;
    }
    for (const key of PROJECT_MODEL_SELECTION_KEYS) {
      if (names(next[key])) delete next[key];
    }
    projectSettingsOverrides[ProjectId.make(projectId)] = next;
  }
  const { [mutation.instanceId]: _preferences, ...harnessModelPreferences } =
    settings.harnessModelPreferences ?? {};
  const cleared = Object.fromEntries(
    NULLABLE_MODEL_SELECTION_KEYS.flatMap((key) => (names(settings[key]) ? [[key, null]] : [])),
  );
  return {
    ...settings,
    ...cleared,
    harnessInstances,
    projectSettingsOverrides,
    favorites:
      settings.favorites?.filter((favorite) => favorite.harness !== mutation.instanceId) ?? null,
    harnessModelPreferences:
      settings.harnessModelPreferences === null ? null : harnessModelPreferences,
    textGenerationModelSelection: names(settings.textGenerationModelSelection)
      ? DEFAULT_SERVER_SETTINGS.textGenerationModelSelection
      : settings.textGenerationModelSelection,
  };
}

const NULLABLE_MODEL_SELECTION_KEYS = [
  "defaultModelSelection",
  "fallbackModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
] as const satisfies ReadonlyArray<keyof ServerSettings>;

const PROJECT_MODEL_SELECTION_KEYS = [
  "defaultModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
] as const satisfies ReadonlyArray<keyof ProjectSettingsOverrides>;

const secretProviderConfigGuards = new Map(
  secretProviderDefinitions.definitions.map((definition) => [
    definition.kind as string,
    Schema.is(definition.configSchema),
  ]),
);

// Rejects a kind this server has not loaded rather than storing a config it cannot check.
function ensureSecretProviderWritesAllowed(
  patch: ServerSettingsPatch,
  settingsPath: string,
): Effect.Effect<void, ServerSettingsError> {
  for (const [id, entry] of Object.entries(patch.secretProviders ?? {})) {
    if (entry === null) continue;
    const isConfig = secretProviderConfigGuards.get(entry.kind);
    const problem =
      isConfig === undefined
        ? `Unsupported secret provider kind: ${entry.kind}.`
        : isConfig(entry.config)
          ? undefined
          : `Invalid ${entry.kind} config for secret provider ${id}.`;
    if (problem !== undefined) {
      return Effect.fail(
        new ServerSettingsError({
          settingsPath,
          operation: "write-secret-provider",
          cause: new Error(problem),
        }),
      );
    }
  }
  return Effect.void;
}

function ensureHarnessInstanceMutationAllowed(
  settings: ServerSettings,
  mutation: HarnessInstanceMutation,
  settingsPath: string,
): Effect.Effect<void, ServerSettingsError> {
  if (
    mutation.operation === "create" &&
    Object.hasOwn(settings.harnessInstances, mutation.instanceId)
  ) {
    return Effect.fail(
      new ServerSettingsError({
        settingsPath,
        operation: "create-harness-instance",
        harnessInstanceId: mutation.instanceId,
      }),
    );
  }
  return Effect.void;
}

/** Applies an updater to one project's overrides without replacing concurrent changes. */
function applyProjectSettingsOverridesUpdate(
  settings: ServerSettings,
  projectId: ProjectId,
  update: (current: ProjectSettingsOverrides | undefined) => ProjectSettingsOverrides,
): ServerSettings {
  return {
    ...settings,
    projectSettingsOverrides: {
      ...settings.projectSettingsOverrides,
      [projectId]: update(settings.projectSettingsOverrides[projectId]),
    },
  };
}

export class ServerSettingsService extends Context.Service<
  ServerSettingsService,
  {
    readonly start: Effect.Effect<void, ServerSettingsError>;

    readonly ready: Effect.Effect<void, ServerSettingsError>;

    /** The administrator's policy as clients see it; absent when unmanaged. */
    readonly managedPolicy?: ManagedPolicySummary | undefined;

    readonly getSettings: Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly updateSettings: (
      patch: ServerSettingsPatch,
      client?: SettingsClient,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly imessageWebhookToken: (rotate: boolean) => Effect.Effect<string, ServerSettingsError>;

    readonly updateHarnessInstance: (
      mutation: HarnessInstanceMutation,
      patch?: ServerSettingsPatch,
      client?: SettingsClient,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    /** One MCP server in a project's overrides, set on the latest settings so no other change is lost. */
    readonly updateProjectMcpServer: (
      projectId: ProjectId,
      name: McpServerName,
      server: McpServerProjectOverride | null,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    /** Updates one project's overrides on the latest settings so no other change is lost. */
    readonly updateProjectSettingsOverrides: (
      projectId: ProjectId,
      update: (current: ProjectSettingsOverrides | undefined) => ProjectSettingsOverrides,
      patch?: ProjectSettingsOverrides,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly withSettingsSnapshot: <A, E, R>(
      use: (settings: ServerSettings) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ServerSettingsError, R>;

    readonly streamChanges: Stream.Stream<ServerSettings>;

    /** Subscribe before reading a snapshot to retain changes before lazy stream startup. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
  }
>()("xcode/serverSettings/ServerSettingsService") {
  static readonly layerTest = (
    overrides: DeepPartial<ServerSettings> = {},
    managedPolicy?: ManagedPolicySummary,
  ) => layerTest(overrides, managedPolicy);
}

const makeTest = Effect.fn("serverSettings.makeTest")(function* (
  overrides: DeepPartial<ServerSettings> = {},
  managedPolicy?: ManagedPolicySummary,
) {
  const { automaticGitFetchInterval, harnessHealthRefreshInterval, ...overridesForMerge } =
    overrides;
  const merged = deepMerge(DEFAULT_SERVER_SETTINGS, overridesForMerge);
  const initialSettings = yield* normalizeServerSettings({
    ...merged,
    ...(automaticGitFetchInterval !== undefined
      ? { automaticGitFetchInterval: automaticGitFetchInterval as Duration.Duration }
      : {}),
    ...(harnessHealthRefreshInterval !== undefined
      ? { harnessHealthRefreshInterval: harnessHealthRefreshInterval as Duration.Duration }
      : {}),
  });
  const currentSettingsRef = yield* Ref.make<ServerSettings>(initialSettings);
  const changesPubSub = yield* PubSub.unbounded<ServerSettings>();
  const writeSemaphore = yield* Semaphore.make(1);
  const getSettings = Ref.get(currentSettingsRef).pipe(Effect.map(resolveTextGenerationHarness));

  const updateTestSettings = (
    patch: ServerSettingsPatch,
    update: (current: ServerSettings) => Effect.Effect<ServerSettings, ServerSettingsError>,
  ): Effect.Effect<ServerSettings, ServerSettingsError> =>
    writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(currentSettingsRef);
        const expected = patch.externalNotifications?.revision;
        if (expected !== undefined)
          yield* checkNotificationRevision(current, expected, "test settings");
        const expectedImessage = patch.notificationChannels?.imessage?.revision;
        if (expectedImessage !== undefined)
          yield* checkImessageRevision(current, expectedImessage, "test settings");
        return yield* update(current).pipe(
          Effect.map((next) => withoutRedirectedSecrets(current, next)),
          Effect.flatMap(normalizeServerSettings),
          Effect.tap((nextSettings) => Ref.set(currentSettingsRef, nextSettings)),
          Effect.map(resolveTextGenerationHarness),
          Effect.tap((resolved) => PubSub.publish(changesPubSub, resolved)),
        );
      }),
    );

  return {
    managedPolicy,
    start: Effect.void,
    ready: Effect.void,
    getSettings,
    updateSettings: (patch, client) =>
      updateTestSettings(patch, (currentSettings) =>
        Effect.succeed(applySettingsPatchForClient(currentSettings, patch, client)),
      ),
    imessageWebhookToken: (rotate) =>
      updateTestSettings({}, (current) =>
        updateImessageWebhookToken(current, rotate, "test settings"),
      ).pipe(Effect.flatMap((settings) => readImessageWebhookToken(settings, "test settings"))),
    updateHarnessInstance: (mutation, patch = {}, client) =>
      updateTestSettings(patch, (currentSettings) =>
        Effect.gen(function* () {
          yield* ensureHarnessInstanceMutationAllowed(currentSettings, mutation, "test settings");
          const patched = applySettingsPatchForClient(currentSettings, patch, client);
          return applyHarnessInstanceMutation(patched, mutation);
        }),
      ),
    updateProjectMcpServer: (projectId, name, server) =>
      updateTestSettings({}, (currentSettings) =>
        Effect.succeed(setProjectMcpServer(currentSettings, projectId, name, server)),
      ),
    updateProjectSettingsOverrides: (projectId, update) =>
      updateTestSettings({}, (currentSettings) =>
        Effect.succeed(applyProjectSettingsOverridesUpdate(currentSettings, projectId, update)),
      ),
    withSettingsSnapshot: (use) =>
      writeSemaphore.withPermits(1)(getSettings.pipe(Effect.flatMap(use))),
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
    get subscribeChanges() {
      return PubSub.subscribe(changesPubSub).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription)),
      );
    },
  } satisfies ServerSettingsService["Service"];
});

/** Test settings; `managedPolicy` only tells consumers a policy applies, it does not lock values. */
export const layerTest = (
  overrides: DeepPartial<ServerSettings> = {},
  managedPolicy?: ManagedPolicySummary,
) => Layer.effect(ServerSettingsService, makeTest(overrides, managedPolicy));

// Accept retired token delivery only on load so one old value cannot reset all settings.
const PersistedResponseStreamingMode = Schema.Union([
  ResponseStreamingMode,
  Schema.Literal("token"),
]).pipe(
  Schema.decodeTo(
    ResponseStreamingMode,
    SchemaTransformation.transform({
      decode: (mode) => (mode === "token" ? "paragraph" : mode),
      encode: (mode) => mode,
    }),
  ),
);
const PersistedServerSettings = Schema.Struct({
  ...ServerSettings.fields,
  responseStreamingMode: PersistedResponseStreamingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("paragraph" as const)),
  ),
  projectSettingsOverrides: Schema.Record(
    ProjectId,
    keepUnknownOverrideKeys(
      Schema.Struct({
        ...ProjectSettingsOverrides.fields,
        responseStreamingMode: Schema.optionalKey(PersistedResponseStreamingMode),
      }),
    ),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});
// Parse first and decode second, so a managed policy can fill its defaults in between.
const decodeSettingsFileJsonExit = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown));
const decodePersistedServerSettingsExit = Schema.decodeUnknownExit(PersistedServerSettings);
const decodeHarnessInstanceIdExit = Schema.decodeUnknownExit(HarnessInstanceId);

/**
 * The settings on disk with the managed policy laid over them, read without the service: no
 * database, no write, no legacy migration. Only a missing file is a first run and reads as the
 * defaults. A file that exists but cannot be read or decoded may hold an opt-out, so it reads with
 * opt-in behaviour off.
 */
export const readServerSettingsFromDisk = Effect.gen(function* () {
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const { settings: managed } = yield* ManagedPolicy.ManagedPolicy;
  const settings = yield* fs.readFileString(settingsPath).pipe(
    Effect.map((raw) => decodeSettingsFile(raw, managed).settings),
    Effect.catch((error) =>
      Effect.succeed(
        error.reason._tag === "NotFound" ? managed.defaults : unreadableSettings(managed),
      ),
    ),
  );
  return managed.applyLocks(settings);
}).pipe(Effect.withSpan("ServerSettings.readServerSettingsFromDisk"));

type ServerSettingsFileReport =
  | { readonly _tag: "Unreadable"; readonly settingsPath: string; readonly reason: string }
  | { readonly _tag: "Rejected"; readonly settingsPath: string; readonly reason: string }
  | {
      readonly _tag: "SkippedHarnessInstances";
      readonly settingsPath: string;
      readonly skippedHarnessInstanceIds: ReadonlyArray<string>;
    };

/** Report read errors, rejected settings and skipped harness instances. A missing file is normal. */
export const readServerSettingsFileReport = Effect.gen(function* () {
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const { settings: managed } = yield* ManagedPolicy.ManagedPolicy;
  const raw = yield* Effect.result(fs.readFileString(settingsPath));
  if (raw._tag === "Failure") {
    const reason = raw.failure.reason._tag;
    if (reason === "NotFound") return Option.none<ServerSettingsFileReport>();
    return Option.some<ServerSettingsFileReport>({ _tag: "Unreadable", settingsPath, reason });
  }
  const { failure, skippedHarnessInstances } = decodeSettingsFile(raw.success, managed);
  if (failure !== undefined) {
    const squashed = Cause.squash(failure);
    return Option.some<ServerSettingsFileReport>({
      _tag: "Rejected",
      settingsPath,
      reason: squashed instanceof Error ? squashed.message : String(squashed),
    });
  }
  if (skippedHarnessInstances.ids.length > 0) {
    return Option.some<ServerSettingsFileReport>({
      _tag: "SkippedHarnessInstances",
      settingsPath,
      skippedHarnessInstanceIds: skippedHarnessInstances.ids,
    });
  }
  return Option.none<ServerSettingsFileReport>();
}).pipe(Effect.withSpan("ServerSettings.readServerSettingsFileReport"));
const LegacyHarnessSettingsJson = fromLenientJson(
  Schema.Struct({
    providers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    bitbucket: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    github: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const decodeLegacyHarnessSettingsJsonExit = Schema.decodeUnknownExit(LegacyHarnessSettingsJson);

/**
 * An MCP server written the way other agents' configs and server docs write one, as
 * `{command, args, env}` or `{url, headers, oauth}`, read as X Code's shape. Headers (often a login)
 * and the OAuth client secret read as sensitive: clients see them redacted, and saving the
 * redacted entry moves the value to the secret store.
 */
function readMcpServerSnippet(entry: unknown): unknown {
  if (!Predicate.isObject(entry) || "transport" in entry) return entry;
  const variables = (values: unknown, sensitive?: true) =>
    Predicate.isObject(values)
      ? Object.entries(values).map(([name, value]) => ({
          name,
          value,
          ...(sensitive && { sensitive }),
        }))
      : values;
  // Other agents' configs write `disabled`; an explicit `enabled` still wins.
  const enabled =
    "enabled" in entry
      ? { enabled: entry.enabled }
      : entry.disabled === true
        ? { enabled: false }
        : {};
  if (typeof entry.command === "string") {
    const { args, env } = entry;
    const transport = { type: "stdio", command: entry.command, args, env: variables(env) };
    return { ...enabled, transport: withoutUndefined(transport) };
  }
  // Google's docs and some editors write `serverUrl`.
  const url = typeof entry.url === "string" ? entry.url : entry.serverUrl;
  if (typeof url === "string") {
    const { oauth } = entry;
    const transport = {
      type: "http",
      url,
      headers: variables(entry.headers, true),
      oauth:
        Predicate.isObject(oauth) && typeof oauth.clientSecret === "string"
          ? { ...oauth, clientSecret: { value: oauth.clientSecret, sensitive: true } }
          : oauth,
    };
    return { ...enabled, transport: withoutUndefined(transport) };
  }
  return entry;
}

const withoutUndefined = (value: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));

const isReservedCatalogName = (name: string) => name.trim() === "xcode_catalog";

function storedReservedCatalogServers(section: unknown): Array<[string, unknown]> {
  return Predicate.isObject(section) && Predicate.isObject(section.mcpServers)
    ? Object.entries(section.mcpServers).filter(([name]) => isReservedCatalogName(name))
    : [];
}

// Keep old definitions available for manual rename without exposing them to providers or clients.
function restoreReservedCatalogServers(encoded: string, stored: unknown): string {
  const global = storedReservedCatalogServers(stored);
  const projects =
    Predicate.isObject(stored) && Predicate.isObject(stored.projectSettingsOverrides)
      ? Object.entries(stored.projectSettingsOverrides).flatMap(([id, section]) => {
          const servers = storedReservedCatalogServers(section);
          return servers.length > 0 ? [[id, servers] as const] : [];
        })
      : [];
  if (global.length === 0 && projects.length === 0) return encoded;
  const next = JSON.parse(encoded) as {
    mcpServers?: Record<string, unknown>;
    projectSettingsOverrides?: Record<string, { mcpServers?: Record<string, unknown> }>;
  };
  if (global.length > 0) next.mcpServers = { ...next.mcpServers, ...Object.fromEntries(global) };
  if (projects.length > 0) {
    const overrides = (next.projectSettingsOverrides ??= {});
    next.projectSettingsOverrides = {
      ...overrides,
      ...Object.fromEntries(
        projects.map(([id, servers]) => [
          id,
          {
            ...overrides[id],
            mcpServers: { ...overrides[id]?.mcpServers, ...Object.fromEntries(servers) },
          },
        ]),
      ),
    };
  }
  return JSON.stringify(next, null, 2);
}

function readMcpServerSnippets(file: unknown): unknown {
  if (!Predicate.isObject(file)) return file;
  const servers = (value: unknown) =>
    Predicate.isObject(value)
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([name]) => !isReservedCatalogName(name))
            .map(([name, entry]) => [name, readMcpServerSnippet(entry)]),
        )
      : value;
  const projects = file.projectSettingsOverrides;
  return withoutUndefined({
    ...file,
    mcpServers: servers(file.mcpServers),
    projectSettingsOverrides: Predicate.isObject(projects)
      ? Object.fromEntries(
          Object.entries(projects).map(([id, overrides]) => [
            id,
            Predicate.isObject(overrides) && overrides.mcpServers !== undefined
              ? { ...overrides, mcpServers: servers(overrides.mcpServers) }
              : overrides,
          ]),
        )
      : projects,
  });
}

const HARNESS_INSTANCE_MAP_KEYS = [
  "harnessInstances",
  "harnessModelPreferences",
  "textGenerators",
] as const;
type HarnessInstanceMapKey = (typeof HARNESS_INSTANCE_MAP_KEYS)[number];
type SkippedRawEntries = ReadonlyArray<readonly [string, unknown]>;

interface SkippedHarnessInstances {
  readonly ids: ReadonlyArray<string>;
  readonly topLevel: ReadonlyArray<readonly [HarnessInstanceMapKey, SkippedRawEntries]>;
  readonly projectHarnessInstances: ReadonlyArray<readonly [string, SkippedRawEntries]>;
}

const EMPTY_SKIPPED_HARNESS_INSTANCES: SkippedHarnessInstances = {
  ids: [],
  topLevel: [],
  projectHarnessInstances: [],
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value);

function filterValidHarnessInstanceKeys(
  record: unknown,
  skippedIds: Set<string>,
): { readonly value: unknown; readonly skipped: SkippedRawEntries } {
  if (!isPlainRecord(record)) return { value: record, skipped: [] };
  const kept: Array<readonly [string, unknown]> = [];
  const skipped: Array<readonly [string, unknown]> = [];
  for (const entry of Object.entries(record)) {
    if (Exit.isSuccess(decodeHarnessInstanceIdExit(entry[0]))) {
      kept.push(entry);
    } else {
      skippedIds.add(entry[0]);
      skipped.push(entry);
    }
  }
  return skipped.length === 0
    ? { value: record, skipped: [] }
    : { value: Object.fromEntries(kept), skipped };
}

/** Drops invalid `HarnessInstanceId` keys so one bad entry does not discard the whole file. */
function skipInvalidHarnessInstances(file: unknown): {
  readonly file: unknown;
  readonly skipped: SkippedHarnessInstances;
} {
  if (!isPlainRecord(file)) return { file, skipped: EMPTY_SKIPPED_HARNESS_INSTANCES };
  const skippedIds = new Set<string>();
  const topLevel: Array<readonly [HarnessInstanceMapKey, SkippedRawEntries]> = [];
  const nextFile: Record<string, unknown> = { ...file };
  for (const key of HARNESS_INSTANCE_MAP_KEYS) {
    const filtered = filterValidHarnessInstanceKeys(file[key], skippedIds);
    if (filtered.skipped.length > 0) {
      nextFile[key] = filtered.value;
      topLevel.push([key, filtered.skipped]);
    }
  }
  const projectHarnessInstances: Array<readonly [string, SkippedRawEntries]> = [];
  if (isPlainRecord(file.projectSettingsOverrides)) {
    const nextProjects = Object.fromEntries(
      Object.entries(file.projectSettingsOverrides).map(([projectId, overrides]) => {
        if (!isPlainRecord(overrides)) return [projectId, overrides];
        const filtered = filterValidHarnessInstanceKeys(overrides.harnessInstances, skippedIds);
        if (filtered.skipped.length === 0) return [projectId, overrides];
        projectHarnessInstances.push([projectId, filtered.skipped]);
        return [projectId, { ...overrides, harnessInstances: filtered.value }];
      }),
    );
    if (projectHarnessInstances.length > 0) nextFile.projectSettingsOverrides = nextProjects;
  }
  if (skippedIds.size === 0) return { file, skipped: EMPTY_SKIPPED_HARNESS_INSTANCES };
  return {
    file: nextFile,
    skipped: { ids: [...skippedIds], topLevel, projectHarnessInstances },
  };
}

function mergeSkippedEntries(
  existing: unknown,
  skipped: SkippedRawEntries,
): Record<string, unknown> {
  const base = isPlainRecord(existing) ? existing : {};
  return Object.fromEntries([
    ...Object.entries(base),
    ...skipped.filter(([id]) => !Object.hasOwn(base, id)),
  ]);
}

/** Re-attaches skipped raw entries on write so migrations and saves do not erase them. */
function restoreSkippedHarnessInstances(
  encoded: unknown,
  skipped: SkippedHarnessInstances,
): unknown {
  if (skipped.ids.length === 0 || !isPlainRecord(encoded)) return encoded;
  const next: Record<string, unknown> = { ...encoded };
  for (const [key, entries] of skipped.topLevel) {
    next[key] = mergeSkippedEntries(next[key], entries);
  }
  if (skipped.projectHarnessInstances.length > 0) {
    const mergedProjects = new Map<string, unknown>(
      Object.entries(
        isPlainRecord(next.projectSettingsOverrides) ? next.projectSettingsOverrides : {},
      ),
    );
    for (const [projectId, entries] of skipped.projectHarnessInstances) {
      const existing = mergedProjects.get(projectId);
      const overrides = isPlainRecord(existing) ? existing : {};
      mergedProjects.set(projectId, {
        ...overrides,
        harnessInstances: mergeSkippedEntries(overrides.harnessInstances, entries),
      });
    }
    next.projectSettingsOverrides = Object.fromEntries(mergedProjects);
  }
  return next;
}

/** Drivers read `config.binaryPath` only, so one written beside `driver` moves into `config`. */
function readInstanceBinaryPaths(file: unknown): unknown {
  if (!Predicate.isObject(file) || !Predicate.isObject(file.harnessInstances)) return file;
  const harnessInstances = Object.fromEntries(
    Object.entries(file.harnessInstances).map(([id, instance]) => {
      if (!Predicate.isObject(instance) || typeof instance.binaryPath !== "string") {
        return [id, instance];
      }
      const { binaryPath, ...rest } = instance;
      const config = rest.config ?? {};
      if (!Predicate.isObject(config) || Array.isArray(config) || config.binaryPath !== undefined) {
        return [id, instance];
      }
      return [id, { ...rest, config: { ...config, binaryPath } }];
    }),
  );
  return { ...file, harnessInstances };
}

/** The file may hold choices we cannot read, so opt-in behaviour stays off. */
const unreadableSettings = (
  managed: ManagedPolicy.ManagedPolicy["Service"]["settings"],
): ServerSettings => ({
  ...managed.defaults,
  continueThreadsAfterServerUpdate: false,
  usageHistoryRetentionDays: "unlimited",
  deleteOldToolCalls: false,
  enablePreviewTunnel: false,
  enableAgentBrowserAccess: false,
  defaultRuntimeMode: "approval-required",
  sidebarAutoSettleAfterDays: null,
  sidebarAutoSettleOnMerge: false,
  promptSuggestionsEnabled: false,
  telemetryTier: "off",
});

/**
 * A settings file as the server reads it: its settings, or the defaults when the file or its
 * legacy fields are rejected, with the cause. Pure, so the CLI reads files as the server does.
 */
function decodeSettingsFile(
  raw: string,
  managed: ManagedPolicy.ManagedPolicy["Service"]["settings"],
) {
  const parsed = decodeSettingsFileJsonExit(raw);
  const sanitized = Exit.isFailure(parsed)
    ? parsed
    : Exit.succeed(skipInvalidHarnessInstances(parsed.value));
  const decoded = Exit.isFailure(sanitized)
    ? sanitized
    : decodePersistedServerSettingsExit(
        managed.withDefaults(readInstanceBinaryPaths(readMcpServerSnippets(sanitized.value.file))),
      );
  const legacy = decodeLegacyHarnessSettingsJsonExit(raw);
  const failure = Exit.isFailure(decoded)
    ? decoded.cause
    : Exit.isFailure(legacy)
      ? legacy.cause
      : undefined;
  const settings: ServerSettings =
    Exit.isSuccess(decoded) && failure === undefined ? decoded.value : unreadableSettings(managed);
  return {
    settings,
    legacy: Exit.isSuccess(legacy) ? legacy.value : undefined,
    failure,
    skippedHarnessInstances:
      failure === undefined && Exit.isSuccess(sanitized)
        ? sanitized.value.skipped
        : EMPTY_SKIPPED_HARNESS_INSTANCES,
  };
}

const LEGACY_BITBUCKET_SECRET_NAMES: Readonly<Record<string, string>> = {
  accessToken: "bitbucket-access-token",
  apiToken: "bitbucket-api-token",
};
const legacyGitHubTokenSecretName = (host: string) =>
  `github-token-${Buffer.from(host.trim().toLowerCase(), "utf8").toString("base64url")}`;

function migrateLegacySourceControlSettings(
  settings: ServerSettings,
  legacy: {
    readonly bitbucket?: Readonly<Record<string, unknown>> | undefined;
    readonly github?: Readonly<Record<string, unknown>> | undefined;
  },
): {
  readonly settings: ServerSettings;
  readonly secretMoves: ReadonlyArray<{ readonly from: string; readonly to: string }>;
} {
  const sourceControlHosts = { ...settings.sourceControlHosts };
  const secretMoves: Array<{ readonly from: string; readonly to: string }> = [];
  if (legacy.bitbucket !== undefined && sourceControlHosts.bitbucket === undefined) {
    sourceControlHosts.bitbucket = legacy.bitbucket;
    for (const [field, from] of Object.entries(LEGACY_BITBUCKET_SECRET_NAMES)) {
      if (legacy.bitbucket[field] !== SECRET_REDACTED) continue;
      secretMoves.push({
        from,
        to: sourceControlHostSecretName({ kind: "bitbucket", field, serverHost: null }),
      });
    }
  }
  if (legacy.github !== undefined && sourceControlHosts.github === undefined) {
    sourceControlHosts.github = legacy.github;
    for (const [serverHost, value] of readSecretFieldValues(legacy.github.tokens)) {
      if (serverHost === null || value !== SECRET_REDACTED) continue;
      secretMoves.push({
        from: legacyGitHubTokenSecretName(serverHost),
        to: sourceControlHostSecretName({ kind: "github", field: "tokens", serverHost }),
      });
    }
  }
  return { settings: { ...settings, sourceControlHosts }, secretMoves };
}

const HISTORY_RESTORED_DRIVERS: ReadonlySet<HarnessDriverKind> = new Set(
  ["cursor", "opencode"].map((driver) => HarnessDriverKind.make(driver)),
);

function migrateLegacyHarnessSettings(
  settings: ServerSettings,
  legacyHarnesses: Readonly<Record<string, unknown>>,
  harnessHistory: ReadonlyArray<{
    readonly harnessName: string;
    readonly harnessInstanceId: string | null;
  }>,
): ServerSettings {
  const usedHarnesses = new Set<string>(harnessHistory.map(({ harnessName }) => harnessName));
  const usedHarnessInstances = new Set<string>(
    harnessHistory.map(({ harnessName, harnessInstanceId }) => harnessInstanceId ?? harnessName),
  );

  const harnessInstances: Record<HarnessInstanceId, HarnessInstanceConfig> = {};
  for (const [instanceId, instance] of Object.entries(settings.harnessInstances) as Array<
    [HarnessInstanceId, HarnessInstanceConfig]
  >) {
    harnessInstances[instanceId] =
      instance.enabled === undefined &&
      HISTORY_RESTORED_DRIVERS.has(instance.driver) &&
      usedHarnessInstances.has(instanceId)
        ? { ...instance, enabled: true }
        : instance;
  }

  const legacyEntries = new Map(Object.entries(legacyHarnesses));
  for (const driver of HISTORY_RESTORED_DRIVERS) {
    if (!legacyEntries.has(driver)) legacyEntries.set(driver, {});
  }
  for (const [kind, blob] of legacyEntries) {
    if (!isHarnessDriverKind(kind) || blob === null || typeof blob !== "object") continue;
    if (Array.isArray(blob)) continue;
    const driver = kind;
    const instanceId = defaultInstanceIdForDriver(driver);
    const { enabled: rawEnabled, ...config } = blob as Record<string, unknown>;
    const existing = harnessInstances[instanceId];
    if (existing !== undefined) {
      // Older builds saved enabled-only default instances and still read config from the legacy blob.
      if (
        existing.config === undefined &&
        existing.driver === driver &&
        Object.keys(config).length > 0
      ) {
        harnessInstances[instanceId] = { ...existing, config };
      }
      continue;
    }

    const explicitEnabled = typeof rawEnabled === "boolean" ? rawEnabled : undefined;
    const enabled =
      explicitEnabled ??
      (HISTORY_RESTORED_DRIVERS.has(driver) && usedHarnesses.has(driver) ? true : undefined);
    const driverDefault = resolveHarnessInstanceEnabled({ driver, config: {} });
    if (Object.keys(config).length === 0 && (enabled === undefined || enabled === driverDefault)) {
      continue;
    }
    harnessInstances[instanceId] = {
      driver,
      ...(enabled === undefined ? {} : { enabled }),
      config,
    } satisfies HarnessInstanceConfig;
  }

  return {
    ...settings,
    harnessInstances,
  };
}

type DriverAllowed = (driver: HarnessDriverKind) => boolean;
const anyDriver: DriverAllowed = () => true;

function resolveTextGenerationHarness(
  settings: ServerSettings,
  isDriverAllowed: DriverAllowed = anyDriver,
): ServerSettings {
  const selection = settings.textGenerationModelSelection;
  return isModelSelectionHarnessEnabled(settings, selection) &&
    isDriverAllowed(
      settings.harnessInstances[selection.instanceId]?.driver ??
        HarnessDriverKind.make(selection.instanceId),
    )
    ? settings
    : fallbackTextGenerationHarness(settings, isDriverAllowed);
}

function fallbackTextGenerationHarness(
  settings: ServerSettings,
  isDriverAllowed: DriverAllowed,
): ServerSettings {
  const fallback = fallbackTextGenerationModelSelection(
    settings.harnessInstances,
    (instanceId, driver) =>
      // A default instance id can be configured with another driver.
      isDriverAllowed(settings.harnessInstances[instanceId]?.driver ?? driver) &&
      resolveHarnessInstanceEnabled(
        settings.harnessInstances[instanceId] ?? { driver, config: {} },
      ),
    { defaultModelSelection: settings.defaultModelSelection },
  );
  return fallback === null ? settings : { ...settings, textGenerationModelSelection: fallback };
}

const ATOMIC_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "backgroundActivity",
  "automaticGitFetchInterval",
  "harnessHealthRefreshInterval",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "visionModelSelection",
  "webSearchModelSelection",
  "textGenerationModelSelection",
  "fallbackModelSelection",
  "pullRequestMergeMethod",
  // Empty by default, these hold one whole value, which a managed policy can default.
  ...Object.entries(DEFAULT_SERVER_SETTINGS).flatMap(([key, value]) =>
    value === null ? [key] : [],
  ),
]);

function stripDefaultServerSettings(current: unknown, defaults: unknown): unknown | undefined {
  if (Array.isArray(current) || Array.isArray(defaults)) {
    return Equal.equals(current, defaults) ? undefined : current;
  }

  if (
    current !== null &&
    defaults !== null &&
    typeof current === "object" &&
    typeof defaults === "object"
  ) {
    const currentRecord = current as Record<string, unknown>;
    const defaultsRecord = defaults as Record<string, unknown>;
    const next: Record<string, unknown> = {};

    for (const key of Object.keys(currentRecord)) {
      if (ATOMIC_SETTINGS_KEYS.has(key)) {
        if (!Equal.equals(currentRecord[key], defaultsRecord[key])) {
          next[key] = currentRecord[key];
        }
      } else {
        const stripped = stripDefaultServerSettings(currentRecord[key], defaultsRecord[key]);
        if (stripped !== undefined) {
          next[key] = stripped;
        }
      }
    }

    return Object.keys(next).length > 0 ? next : undefined;
  }

  return Object.is(current, defaults) ? undefined : current;
}

const decodeProjectScriptsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ProjectScript)),
);
const decodeModelSelectionJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(ModelSelection)),
);

interface LegacyProjectSettingsRow {
  readonly projectId: string;
  readonly defaultModelSelection: string | null;
  readonly defaultThreadEnvMode: string | null;
  readonly autoPull: number;
  readonly scripts: string;
}

// projectSettingsFolded prevents restarts from undoing later UI resets.
function foldLegacyProjectSettings(
  settings: ServerSettings,
  rows: ReadonlyArray<LegacyProjectSettingsRow>,
): ServerSettings {
  if (settings.projectSettingsFolded) return settings;
  if (
    rows.length === 0 &&
    Object.keys(settings.projectAgentBrowserAccessOverrides).length === 0 &&
    Object.keys(settings.projectAutoPullOverrides).length === 0 &&
    Object.keys(settings.projectScriptOverrides).length === 0
  ) {
    return settings;
  }
  const entries: Record<string, ProjectSettingsOverrides> = {
    ...settings.projectSettingsOverrides,
  };
  const set = <K extends keyof ProjectSettingsOverrides>(
    projectId: string,
    key: K,
    value: ProjectSettingsOverrides[K] | undefined,
  ) => {
    if (value === undefined) return;
    const entry = entries[projectId] ?? {};
    if (Object.hasOwn(entry, key)) return;
    entries[projectId] = { ...entry, [key]: value };
  };
  for (const [projectId, value] of Object.entries(settings.projectAgentBrowserAccessOverrides)) {
    set(projectId, "enableAgentBrowserAccess", value);
  }
  for (const [projectId, value] of Object.entries(settings.projectAutoPullOverrides)) {
    set(projectId, "defaultAutoPull", value);
  }
  // A stored null resets to machine defaults, so the project's aggregate scripts must not resurface.
  const resetScripts = new Set<string>();
  for (const [projectId, value] of Object.entries(settings.projectScriptOverrides)) {
    if (value === null) resetScripts.add(projectId);
    else set(projectId, "defaultProjectScripts", value);
  }
  for (const row of rows) {
    const model = decodeModelSelectionJson(row.defaultModelSelection ?? "null");
    if (Option.isSome(model) && model.value !== null) {
      set(row.projectId, "defaultModelSelection", model.value);
    }
    if (row.defaultThreadEnvMode === "local" || row.defaultThreadEnvMode === "worktree") {
      set(row.projectId, "defaultThreadEnvMode", row.defaultThreadEnvMode);
    }
    if (row.autoPull === 1) set(row.projectId, "defaultAutoPull", true);
    const scripts = decodeProjectScriptsJson(row.scripts);
    if (Option.isSome(scripts) && scripts.value.length > 0 && !resetScripts.has(row.projectId)) {
      set(row.projectId, "defaultProjectScripts", scripts.value);
    }
  }
  const projectSettingsOverrides = Object.fromEntries(
    Object.entries(entries).filter(([, entry]) => Object.keys(entry).length > 0),
  );
  return {
    ...settings,
    projectSettingsOverrides,
    projectSettingsFolded: true,
    ...deriveLegacyProjectOverrides({ projectSettingsOverrides }),
  };
}

const make = Effect.gen(function* () {
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const sql = yield* SqlClient.SqlClient;
  const {
    settings: managed,
    harnesses: managedHarnesses,
    summary: managedPolicy,
  } = yield* ManagedPolicy.ManagedPolicy;
  // Locks are laid over every settings value that leaves this service, never persisted.
  const toEffective = (settings: ServerSettings) =>
    resolveTextGenerationHarness(
      managedHarnesses.applyLimits(managed.applyLocks(settings)),
      managedHarnesses.isDriverAllowed,
    );
  const writeSemaphore = yield* Semaphore.make(1);
  const cacheKey = "settings" as const;
  const changesPubSub = yield* PubSub.unbounded<ServerSettings>();
  const startedRef = yield* Ref.make(false);
  const startedDeferred = yield* Deferred.make<void, ServerSettingsError>();
  const watcherScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(watcherScope, Exit.void));

  const emitChange = (settings: ServerSettings) =>
    PubSub.publish(changesPubSub, settings).pipe(Effect.asVoid);

  const readConfigExists = fs.exists(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "check-exists",
          cause,
        }),
    ),
  );

  const readRawConfig = fs.readFileString(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "read-file",
          cause,
        }),
    ),
  );

  // The file before this write, parsed, for settings that must stay on disk.
  const readStoredSettings = Effect.gen(function* () {
    if (!(yield* readConfigExists)) return undefined;
    const parsed = decodeSettingsFileJsonExit(yield* readRawConfig);
    return Exit.isSuccess(parsed) ? parsed.value : undefined;
  });

  const writeSettingsAtomically = Effect.fnUntraced(
    function* (
      settings: ServerSettings,
      skippedHarnessInstances: SkippedHarnessInstances = EMPTY_SKIPPED_HARNESS_INSTANCES,
    ) {
      const stripped = stripDefaultServerSettings(settings, managed.defaults) ?? {};
      const stored = yield* readStoredSettings;
      const sparseSettings =
        managed.keepStored === undefined
          ? stripped
          : managed.keepStored(stripped, settings, stored, (key) => ATOMIC_SETTINGS_KEYS.has(key));
      const sparseSettingsJson =
        skippedHarnessInstances.ids.length === 0
          ? yield* encodeServerSettingsJson(sparseSettings)
          : yield* encodeUnknownJson(
              restoreSkippedHarnessInstances(
                yield* encodeSparseServerSettings(sparseSettings),
                skippedHarnessInstances,
              ),
            );

      return yield* writeFileStringAtomically({
        filePath: settingsPath,
        contents: `${restoreReservedCatalogServers(sparseSettingsJson, stored)}\n`,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
    },
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "write-file",
          cause,
        }),
    ),
  );

  const moveInlineSettingsSecrets = Effect.fn("serverSettings.moveInlineSettingsSecrets")(
    function* (settings: ServerSettings) {
      const pending: SettingsSecret[] = [];
      mapSettingsSecrets(settings, (secret) => {
        if (secret.kind === "field" && !secret.redacted && secret.value.length > 0) {
          pending.push(secret);
        }
        return secret;
      });
      const moved = new Set<string>();
      for (const secret of pending) {
        const stored = yield* secretStore
          .set(secret.secretName, textEncoder.encode(secret.value))
          .pipe(
            Effect.as(true),
            Effect.catch(() =>
              Effect.logWarning("failed to move a settings secret into the secret store").pipe(
                Effect.as(false),
              ),
            ),
          );
        if (stored) moved.add(secret.secretName);
      }
      const withMoved =
        moved.size === 0
          ? settings
          : mapSettingsSecrets(settings, (secret) =>
              moved.has(secret.secretName) ? { value: "", redacted: true } : secret,
            );
      // MCP values written into the file stay as written: X Code never rewrites a value it was given.
      // A redacted value with nothing stored (a server renamed by hand) shows as empty, so the
      // file stops claiming a secret the server can't send. A failed read counts as stored.
      const stored = new Set<string>();
      for (const secretName of mcpServerSecretNames(withMoved)) {
        const value = yield* secretStore.get(secretName).pipe(Effect.option);
        if (Option.isNone(value) || Option.isSome(value.value)) stored.add(secretName);
      }
      const checked = forgetMissingMcpServerSecrets(withMoved, stored);
      if (checked.missing.length > 0) {
        yield* Effect.logWarning("MCP server secrets missing from the secret store", {
          variables: checked.missing,
        });
      }
      return checked.settings;
    },
  );

  const loadSettingsFromDisk = Effect.gen(function* () {
    let settings = managed.defaults;
    let legacyHarnesses: Readonly<Record<string, unknown>> | undefined;
    let legacySourceControl: Parameters<typeof migrateLegacySourceControlSettings>[1] = {};
    let parseFailure = Option.none<unknown>();
    let skippedHarnessInstances = EMPTY_SKIPPED_HARNESS_INSTANCES;

    if (yield* readConfigExists) {
      const file = decodeSettingsFile(yield* readRawConfig, managed);
      if (file.legacy !== undefined) {
        legacyHarnesses = file.legacy.providers;
        legacySourceControl = { bitbucket: file.legacy.bitbucket, github: file.legacy.github };
      }
      settings = file.settings;
      skippedHarnessInstances = file.skippedHarnessInstances;
      if (file.failure !== undefined) {
        parseFailure = Option.some(Cause.squash(file.failure));
        yield* Effect.logWarning("failed to parse settings.json, using defaults", {
          path: settingsPath,
          issues: Cause.pretty(file.failure),
          cause: file.failure,
        });
      } else if (skippedHarnessInstances.ids.length > 0) {
        yield* Effect.logWarning("skipped invalid harness instance keys in settings.json", {
          path: settingsPath,
          skippedCount: skippedHarnessInstances.ids.length,
          instanceIds: skippedHarnessInstances.ids
            .slice(0, 20)
            .map((id) => (id.length > 128 ? `${id.slice(0, 125)}...` : id)),
        });
      }
    }
    // Settings saved by a server that kept the mode in `compactIdleThreads` move
    // it to `idleCompaction`, so that switch goes to clients as a boolean. The
    // defaults gain the field too, which tells clients this server reads modes.
    settings = withIdleCompaction(settings, globalIdleCompaction(settings));

    // A file that failed to decode must stay on disk for the user to repair.
    const settingsFileTrusted = Option.isNone(parseFailure);
    const readHarnessHistory = sql<{
      readonly harnessName: string;
      readonly harnessInstanceId: string | null;
    }>`
      SELECT DISTINCT
        provider_name AS "harnessName",
        harness_instance_id AS "harnessInstanceId"
      FROM projection_thread_sessions
      WHERE provider_name IN ('cursor', 'opencode')
      UNION
      SELECT DISTINCT
        provider_name AS "harnessName",
        harness_instance_id AS "harnessInstanceId"
      FROM harness_session_runtime
      WHERE provider_name IN ('cursor', 'opencode')
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "read-harness-history",
            cause,
          }),
      ),
    );

    const legacyProjectRows =
      settings.projectSettingsFolded || !settingsFileTrusted
        ? []
        : yield* sql<LegacyProjectSettingsRow>`
          SELECT
            project_id AS "projectId",
            default_model_selection_json AS "defaultModelSelection",
            default_thread_env_mode AS "defaultThreadEnvMode",
            auto_pull AS "autoPull",
            scripts_json AS "scripts"
          FROM projection_projects
          WHERE deleted_at IS NULL
        `.pipe(
            NodeSqliteClient.readOnly,
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: "read-project-settings",
                  cause,
                }),
            ),
          );

    const loaded = migrateHarnessDisplayNames(
      normalizeHarnessInstances(
        legacyHarnesses === undefined
          ? settings
          : migrateLegacyHarnessSettings(settings, legacyHarnesses, yield* readHarnessHistory),
      ),
    );
    const folded = settingsFileTrusted
      ? foldLegacyProjectSettings(loaded, legacyProjectRows)
      : loaded;
    // Remove retired keys only after copying secrets and writing the new file; failures retry on next load.
    const legacySecretsCopied = yield* Effect.forEach(
      settingsFileTrusted
        ? migrateLegacySourceControlSettings(folded, legacySourceControl).secretMoves
        : [],
      (move) =>
        secretStore.get(move.from).pipe(
          Effect.flatMap((secret) =>
            Option.isNone(secret) ? Effect.void : secretStore.set(move.to, secret.value),
          ),
          Effect.as(true),
          Effect.catch(() =>
            Effect.logWarning("failed to copy a source control secret to its new name", {
              secretName: move.to,
            }).pipe(Effect.as(false)),
          ),
        ),
    ).pipe(Effect.map((copied) => copied.every(Boolean)));
    const hasLegacySourceControl =
      settingsFileTrusted &&
      legacySecretsCopied &&
      (legacySourceControl.bitbucket !== undefined || legacySourceControl.github !== undefined);
    const sourceControlMigration = hasLegacySourceControl
      ? migrateLegacySourceControlSettings(folded, legacySourceControl)
      : { settings: folded, secretMoves: [] };
    const migrated = settingsFileTrusted
      ? yield* moveInlineSettingsSecrets(sourceControlMigration.settings)
      : folded;
    if (
      migrated !== loaded ||
      (settingsFileTrusted && legacyHarnesses !== undefined) ||
      hasLegacySourceControl
    ) {
      yield* writeSettingsAtomically(migrated, skippedHarnessInstances);
      for (const move of sourceControlMigration.secretMoves) {
        yield* secretStore.remove(move.from).pipe(Effect.ignore);
      }
    }
    return { settings: migrated, parseFailure, skippedHarnessInstances };
  });

  const settingsCache = yield* Cache.makeWith((_key: typeof cacheKey) => loadSettingsFromDisk, {
    capacity: 1,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  });

  const getSettingsFromCache = Cache.get(settingsCache, cacheKey).pipe(
    Effect.map((loaded) => loaded.settings),
  );
  const reloadSettings = Cache.invalidate(settingsCache, cacheKey).pipe(
    Effect.andThen(Cache.get(settingsCache, cacheKey)),
  );

  const materializeSettingsSecrets = Effect.fn("serverSettings.materializeSettingsSecrets")(
    function* (settings: ServerSettings): Effect.fn.Return<ServerSettings, ServerSettingsError> {
      const storedSecrets = new Map<string, string>();
      const pending = new Map<string, SettingsSecret>();
      mapSettingsSecrets(settings, (secret) => {
        if (secret.sensitive && secret.redacted) pending.set(secret.secretName, secret);
        return secret;
      });
      for (const secret of pending.values()) {
        const value = yield* secretStore.get(secret.secretName).pipe(
          Effect.mapError(
            (cause) =>
              new ServerSettingsError({
                settingsPath,
                operation: "read-secret",
                harnessInstanceId: secret.harnessInstanceId,
                environmentVariable: secret.environmentVariable,
                cause,
              }),
          ),
        );
        storedSecrets.set(
          secret.secretName,
          Option.isSome(value) ? textDecoder.decode(value.value) : "",
        );
      }
      const mcpSecrets = new Map<string, string>();
      for (const secretName of mcpServerSecretNames(settings)) {
        const value = yield* secretStore
          .get(secretName)
          .pipe(
            Effect.mapError(
              (cause) => new ServerSettingsError({ settingsPath, operation: "read-secret", cause }),
            ),
          );
        if (Option.isSome(value)) mcpSecrets.set(secretName, textDecoder.decode(value.value));
      }
      return materializeMcpServerSecrets(
        mapSettingsSecrets(settings, (secret) => {
          const stored = storedSecrets.get(secret.secretName) ?? "";
          return {
            value: secret.sensitive && secret.redacted ? stored : secret.value,
            redacted:
              secret.sensitive &&
              secret.redacted &&
              (secret.kind === "environment" ||
                (!stored && secret.secretName.startsWith(NOTIFICATION_SIGNING_KEY_PREFIX))),
          };
        }),
        mcpSecrets,
      );
    },
  );

  // Background sweeps read settings every few seconds; reading secret files each time is wasted.
  // Every secret write rewrites the settings file, so a new cached object implies fresh secrets.
  let materialized: { readonly source: ServerSettings; readonly value: ServerSettings } | null =
    null;
  // Odd while a save changes secrets. A read overlapping one may pair the old settings with the
  // new secrets, so it returns the last whole snapshot instead, or waits when there is none.
  let secretWriteGeneration = 0;
  const bumpSecretWriteGeneration = Effect.sync(() => {
    secretWriteGeneration++;
  });
  const getMaterializedSettings: Effect.Effect<ServerSettings, ServerSettingsError> =
    Effect.suspend(() => {
      const generation = secretWriteGeneration;
      return getSettingsFromCache.pipe(
        Effect.flatMap((source) => {
          if (materialized?.source === source) return Effect.succeed(materialized.value);
          return materializeSettingsSecrets(source).pipe(
            Effect.flatMap((settings) => {
              if (generation % 2 === 0 && generation === secretWriteGeneration) {
                materialized = { source, value: toEffective(settings) };
                return Effect.succeed(materialized.value);
              }
              return materialized === null
                ? writeSemaphore.withPermits(1)(getMaterializedSettings)
                : Effect.succeed(materialized.value);
            }),
          );
        }),
      );
    });

  type SecretChange = {
    readonly secretName: string;
    readonly harnessInstanceId?: string;
    readonly environmentVariable?: string;
  } & (
    | { readonly kind: "write"; readonly value: Uint8Array }
    // A renamed MCP server or variable: the value moves to the new name.
    | { readonly kind: "copy"; readonly from: string }
    | { readonly kind: "remove"; readonly operation: "remove-secret" | "remove-stale-secret" }
  );

  const persistSettingsSecrets = (current: ServerSettings, next: ServerSettings) =>
    Effect.sync(() => {
      // Only sensitive rows own a stored secret; a plain duplicate must not hide one from cleanup.
      const previous = new Map<string, SettingsSecret>();
      const inlineValues = new Map<string, string>();
      mapSettingsSecrets(current, (secret) => {
        if (!secret.sensitive) return secret;
        previous.set(secret.secretName, secret);
        if (!secret.redacted && secret.value.length > 0) {
          inlineValues.set(secret.secretName, secret.value);
        }
        return secret;
      });
      const changes: SecretChange[] = [];
      const nextSecretNames = new Set<string>();
      const keptSecretNames = new Set<string>();
      const writtenSecretNames = new Set<string>();
      const inlineWrites = new Map<string, SecretChange>();
      const settings = mapSettingsSecrets(withEchoedSecretReferences(current, next), (secret) => {
        const metadata = {
          secretName: secret.secretName,
          ...(secret.harnessInstanceId !== undefined
            ? { harnessInstanceId: secret.harnessInstanceId }
            : {}),
          ...(secret.environmentVariable !== undefined
            ? { environmentVariable: secret.environmentVariable }
            : {}),
        };
        if (!secret.sensitive) {
          changes.push({ ...metadata, kind: "remove", operation: "remove-secret" });
          return { value: secret.value, redacted: false };
        }
        if (secret.redacted) {
          keptSecretNames.add(secret.secretName);
          nextSecretNames.add(secret.secretName);
          const inlineValue = inlineValues.get(secret.secretName);
          if (inlineValue !== undefined) {
            inlineWrites.set(secret.secretName, {
              ...metadata,
              kind: "write",
              value: textEncoder.encode(inlineValue),
            });
          }
          return { value: "", redacted: true };
        }
        if (secret.value.length === 0) {
          changes.push({ ...metadata, kind: "remove", operation: "remove-secret" });
          return { value: "", redacted: false };
        }
        nextSecretNames.add(secret.secretName);
        writtenSecretNames.add(secret.secretName);
        changes.push({ ...metadata, kind: "write", value: textEncoder.encode(secret.value) });
        return { value: "", redacted: true };
      });
      // A legacy inline value only moves to the store when no row in this save replaces it.
      for (const [secretName, change] of inlineWrites) {
        if (!writtenSecretNames.has(secretName)) changes.push(change);
      }
      for (const secret of previous.values()) {
        if (nextSecretNames.has(secret.secretName)) continue;
        if (changes.some((change) => change.secretName === secret.secretName)) continue;
        changes.push({
          kind: "remove",
          secretName: secret.secretName,
          operation: "remove-stale-secret",
          ...(secret.harnessInstanceId !== undefined
            ? { harnessInstanceId: secret.harnessInstanceId }
            : {}),
          ...(secret.environmentVariable !== undefined
            ? { environmentVariable: secret.environmentVariable }
            : {}),
        });
      }
      // A redacted row still claims its stored secret, so a duplicate row must not remove it.
      const kept = changes.filter(
        (change) => change.kind === "write" || !keptSecretNames.has(change.secretName),
      );
      // MCP server variables keep their own secret names, which follow a rename.
      const mcp = planMcpServerSecrets(current, settings);
      for (const change of mcp.changes) {
        kept.push(
          change.kind === "write"
            ? {
                kind: "write",
                secretName: change.secretName,
                value: textEncoder.encode(change.value),
              }
            : change.kind === "copy"
              ? { kind: "copy", secretName: change.secretName, from: change.from }
              : { kind: "remove", secretName: change.secretName, operation: "remove-secret" },
        );
      }
      return { settings: mcp.settings, changes: kept };
    });

  const rollbackSettingsSecretWrites = (
    writes: ReadonlyArray<{
      readonly secretName: string;
      readonly previousValue: Option.Option<Uint8Array>;
      readonly harnessInstanceId?: string;
      readonly environmentVariable?: string;
    }>,
  ) =>
    Effect.forEach(
      writes.toReversed(),
      (write) =>
        (Option.isSome(write.previousValue)
          ? secretStore.set(write.secretName, write.previousValue.value)
          : secretStore.remove(write.secretName)
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("failed to roll back settings secret", {
              harnessInstanceId: write.harnessInstanceId,
              environmentVariable: write.environmentVariable,
              cause,
            }),
          ),
        ),
      { discard: true },
    );

  const applySettingsSecretChanges = (changes: ReadonlyArray<SecretChange>) => {
    const applied: Array<{
      readonly secretName: string;
      readonly previousValue: Option.Option<Uint8Array>;
      readonly harnessInstanceId?: string;
      readonly environmentVariable?: string;
    }> = [];
    const rollback = Effect.suspend(() => rollbackSettingsSecretWrites(applied));
    const readSecret = (change: SecretChange, secretName: string) =>
      secretStore.get(secretName).pipe(
        Effect.mapError(
          (cause) =>
            new ServerSettingsError({
              settingsPath,
              operation: "read-secret",
              harnessInstanceId: change.harnessInstanceId,
              environmentVariable: change.environmentVariable,
              cause,
            }),
        ),
      );
    const apply = (copied: ReadonlyMap<string, Option.Option<Uint8Array>>) =>
      Effect.forEach(
        changes,
        (change) =>
          Effect.gen(function* () {
            let value: Uint8Array | undefined;
            if (change.kind === "write") value = change.value;
            if (change.kind === "copy") {
              const source = copied.get(change.secretName) ?? Option.none();
              // With nothing to copy, the target is removed: its value belongs to the replaced config.
              if (Option.isSome(source)) value = source.value;
            }
            const previousValue = yield* readSecret(change, change.secretName);
            // A store operation may mutate before reporting an error (for example chmod after rename).
            applied.push({ ...change, previousValue });
            yield* (
              value !== undefined
                ? secretStore.set(change.secretName, value)
                : secretStore.remove(change.secretName)
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new ServerSettingsError({
                    settingsPath,
                    operation:
                      change.kind === "remove"
                        ? change.operation
                        : value === undefined
                          ? "remove-secret"
                          : "write-secret",
                    harnessInstanceId: change.harnessInstanceId,
                    environmentVariable: change.environmentVariable,
                    cause,
                  }),
              ),
            );
          }),
        { discard: true },
      );
    // Every copy reads its source before anything is written or removed, so a
    // rename that swaps two names, or drops the old one, still moves both values.
    return Effect.forEach(
      changes.filter((change) => change.kind === "copy"),
      (change) =>
        readSecret(change, change.from).pipe(
          Effect.map((source) => [change.secretName, source] as const),
        ),
    ).pipe(
      Effect.flatMap((sources) => apply(new Map(sources))),
      Effect.tapError(() => rollback),
      Effect.as(rollback),
    );
  };

  const updateAndPersistSettings = (
    patch: ServerSettingsPatch,
    update: (current: ServerSettings) => Effect.Effect<ServerSettings, ServerSettingsError>,
    skipUnchanged = false,
  ): Effect.Effect<ServerSettings, ServerSettingsError> =>
    writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const { settings: current, parseFailure, skippedHarnessInstances } = yield* reloadSettings;
        if (Option.isSome(parseFailure)) {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "read-file",
            cause: parseFailure.value,
          });
        }
        const expected = patch.externalNotifications?.revision;
        if (expected !== undefined) {
          const snapshot = yield* materializeSettingsSecrets({
            ...DEFAULT_SERVER_SETTINGS,
            externalNotifications: current.externalNotifications,
          });
          yield* checkNotificationRevision(managed.applyLocks(snapshot), expected, settingsPath);
        }
        const expectedImessage = patch.notificationChannels?.imessage?.revision;
        if (expectedImessage !== undefined) {
          const snapshot = yield* materializeSettingsSecrets({
            ...DEFAULT_SERVER_SETTINGS,
            ...(current.notificationChannels === undefined
              ? {}
              : { notificationChannels: current.notificationChannels }),
          });
          yield* checkImessageRevision(
            managed.applyLocks(snapshot),
            expectedImessage,
            settingsPath,
          );
        }
        const nextSettings = yield* update(current);
        if (skipUnchanged && nextSettings === current) return yield* getMaterializedSettings;
        // An older client echoes a reference as the redacted marker; restore it before vetting so
        // a removed provider's reference is cleared below rather than restored by persistence.
        const updated = withoutRedirectedSecrets(
          current,
          withEchoedObservabilityUrls(current, withEchoedSecretReferences(current, nextSettings)),
        );
        // Vet before secrets: a variable the policy hides from clients is not one they removed.
        const vetted = managed.vetWrite(current, yield* normalizeServerSettings(updated), patch);
        if (vetted._tag === "Locked") {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "write-managed-setting",
            managedSetting: vetted.path,
            managedBy: managedPolicy?.organization,
          });
        }
        const vettedHarnesses = managedHarnesses.vetWrite(current, vetted.settings);
        if (vettedHarnesses._tag === "Locked") {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "write-managed-setting",
            managedSetting: vettedHarnesses.path,
            managedBy: managedPolicy?.organization,
          });
        }
        if (vettedHarnesses._tag === "Disallowed") {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "use-disallowed-harness",
            harnessInstanceId: vettedHarnesses.instanceId,
            harnessLabel: vettedHarnesses.label,
            managedBy: managedPolicy?.organization,
          });
        }
        // After vetting, which can keep stored variables a policy hides from clients.
        const persisted = yield* persistSettingsSecrets(
          current,
          withoutRemovedSecretProviderReferences(current, vettedHarnesses.settings),
        );
        const next = yield* normalizeServerSettings(persisted.settings);
        const resolved = yield* Effect.uninterruptibleMask(() =>
          Effect.gen(function* () {
            yield* bumpSecretWriteGeneration;
            const rollbackSecretChanges = yield* applySettingsSecretChanges(persisted.changes);
            const materializedExit = yield* Effect.exit(materializeSettingsSecrets(next));
            if (Exit.isFailure(materializedExit)) {
              yield* rollbackSecretChanges;
              return yield* Effect.failCause(materializedExit.cause);
            }
            const writeExit = yield* Effect.exit(
              writeSettingsAtomically(next, skippedHarnessInstances),
            );
            if (Exit.isFailure(writeExit)) {
              yield* rollbackSecretChanges;
              return yield* Effect.failCause(writeExit.cause);
            }
            yield* Cache.set(settingsCache, cacheKey, {
              settings: next,
              parseFailure: Option.none(),
              skippedHarnessInstances,
            });
            materialized = { source: next, value: toEffective(materializedExit.value) };
            return materialized.value;
          }).pipe(Effect.ensuring(bumpSecretWriteGeneration)),
        );
        yield* emitChange(resolved);
        return resolved;
      }),
    );

  const withSettingsSnapshot: ServerSettingsService["Service"]["withSettingsSnapshot"] = (use) =>
    writeSemaphore.withPermits(1)(getMaterializedSettings.pipe(Effect.flatMap(use)));

  // Changes carry secrets read under the lock, so a late consumer can't pair them with a later save.
  const revalidateAndEmit = writeSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const { settings } = yield* reloadSettings;
      const value = yield* getMaterializedSettings.pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to materialize settings secrets", {
            operation: error.operation,
            harnessInstanceId: error.harnessInstanceId,
            environmentVariable: error.environmentVariable,
            cause: error.cause,
          }).pipe(Effect.as(toEffective(settings))),
        ),
      );
      yield* emitChange(value);
    }),
  );

  // `ready` completes once the watch is registered, or once it fails to be.
  const watchFileChanges = (filePath: string, ready: Deferred.Deferred<void>) => {
    const directory = pathService.dirname(filePath);
    const fileName = pathService.basename(filePath);
    const resolvedFilePath = pathService.resolve(filePath);
    const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
    return fs.watch(directory, { onReady: markReady }).pipe(
      Stream.filter(
        (event) =>
          event.path === fileName ||
          event.path === filePath ||
          pathService.resolve(directory, event.path) === resolvedFilePath,
      ),
      Stream.as(undefined),
      Stream.ensuring(Effect.sync(markReady)),
    );
  };

  // A directory watch follows the directory's inode, so when the target's
  // directory is renamed away and another takes its path, watch the new one.
  const watchLinkTargetChanges = (linkTargetPath: string, ready: Deferred.Deferred<void>) =>
    watchDirectoryReplacements(
      (parentReady) => watchFileChanges(pathService.dirname(linkTargetPath), parentReady),
      Stream.unwrap(
        Effect.gen(function* () {
          const registered = yield* Deferred.make<void>();
          return Stream.merge(
            watchFileChanges(linkTargetPath, registered).pipe(Stream.ignoreCause({ log: true })),
            // Startup reloads once ready. Later watches trigger their own reload.
            Stream.fromEffect(
              Deferred.await(registered).pipe(Effect.andThen(Deferred.succeed(ready, undefined))),
            ).pipe(
              Stream.filter((completedStartup) => !completedStartup),
              Stream.as(undefined),
            ),
          );
        }),
      ),
    );

  const startWatcher = Effect.gen(function* () {
    const settingsDir = pathService.dirname(settingsPath);

    yield* fs.makeDirectory(settingsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "prepare-directory",
            cause,
          }),
      ),
    );

    const revalidateAndEmitSafely = revalidateAndEmit.pipe(Effect.ignoreCause({ log: true }));

    // Watch symlink targets' directories for rewrites; re-resolve link changes to follow repointing.
    const watchLinkTarget = Effect.gen(function* () {
      const linkTargetPath = yield* resolveSymlinkTarget(settingsPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
      if (linkTargetPath === pathService.resolve(settingsPath)) {
        return Option.none<string>();
      }
      yield* fs
        .makeDirectory(pathService.dirname(linkTargetPath), { recursive: true })
        .pipe(Effect.ignore({ log: true }));
      return Option.some(linkTargetPath);
    }).pipe(Effect.orElseSucceed(() => Option.none<string>()));

    const settingsReady = yield* Deferred.make<void>();
    const linkTargetReady = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const [settingsEvents, resolveEvents] = yield* watchFileChanges(
        settingsPath,
        settingsReady,
      ).pipe(
        Stream.ignoreCause({ log: true }),
        Stream.broadcastN({ n: 2, capacity: 1, strategy: "sliding" }),
      );
      // Buffer settings path changes while resolving the first target.
      const linkTargetEvents = Stream.fromEffect(
        Deferred.await(settingsReady).pipe(Effect.andThen(watchLinkTarget)),
      ).pipe(
        Stream.concat(resolveEvents.pipe(Stream.mapEffect(() => watchLinkTarget))),
        Stream.changes,
        Stream.switchMap(
          Option.match({
            onNone: () =>
              Stream.fromEffect(Deferred.succeed(linkTargetReady, undefined)).pipe(Stream.drain),
            onSome: (linkTargetPath) => watchLinkTargetChanges(linkTargetPath, linkTargetReady),
          }),
        ),
      );

      // Saves emit multiple events; fs.watch may fire before content is flushed.
      yield* Stream.merge(settingsEvents, linkTargetEvents).pipe(
        Stream.debounce(Duration.millis(100)),
        Stream.runForEach(() => revalidateAndEmitSafely),
      );
    }).pipe(
      Effect.scoped,
      Effect.ignoreCause({ log: true }),
      Effect.ensuring(Deferred.succeed(linkTargetReady, undefined)),
      Effect.forkIn(watcherScope),
    );
    // Edits made once `start` returns must reach a registered watch.
    yield* Deferred.await(linkTargetReady);
  });

  const start = Effect.gen(function* () {
    const shouldStart = yield* Ref.modify(startedRef, (started) => [!started, true]);
    if (!shouldStart) {
      return yield* Deferred.await(startedDeferred);
    }

    const startup = Effect.gen(function* () {
      yield* startWatcher;
      yield* reloadSettings;
    });

    const startupExit = yield* Effect.exit(startup);
    if (startupExit._tag === "Failure") {
      yield* Deferred.failCause(startedDeferred, startupExit.cause).pipe(Effect.orDie);
      return yield* Effect.failCause(startupExit.cause);
    }

    yield* Deferred.succeed(startedDeferred, undefined).pipe(Effect.orDie);
  });

  return {
    managedPolicy,
    start,
    ready: Deferred.await(startedDeferred),
    getSettings: getMaterializedSettings,
    updateSettings: (patch, client) =>
      updateAndPersistSettings(patch, (current) =>
        ensureSecretProviderWritesAllowed(patch, settingsPath).pipe(
          Effect.as(applySettingsPatchForClient(current, patch, client)),
        ),
      ),
    imessageWebhookToken: (rotate) =>
      updateAndPersistSettings(
        {},
        (current) => updateImessageWebhookToken(current, rotate, settingsPath),
        true,
      ).pipe(Effect.flatMap((settings) => readImessageWebhookToken(settings, settingsPath))),
    updateHarnessInstance: (mutation, patch = {}, client) =>
      updateAndPersistSettings(patch, (current) =>
        Effect.gen(function* () {
          yield* ensureSecretProviderWritesAllowed(patch, settingsPath);
          yield* ensureHarnessInstanceMutationAllowed(current, mutation, settingsPath);
          const patched = applySettingsPatchForClient(current, patch, client);
          return applyHarnessInstanceMutation(patched, mutation);
        }),
      ),
    updateProjectMcpServer: (projectId, name, server) =>
      updateAndPersistSettings({}, (current) =>
        Effect.succeed(setProjectMcpServer(current, projectId, name, server)),
      ),
    updateProjectSettingsOverrides: (projectId, update, patch) =>
      updateAndPersistSettings(
        patch === undefined ? {} : { projectSettingsOverrides: { [projectId]: patch } },
        (current) =>
          Effect.succeed(applyProjectSettingsOverridesUpdate(current, projectId, update)),
      ),
    withSettingsSnapshot,
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
    get subscribeChanges() {
      return PubSub.subscribe(changesPubSub).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription)),
      );
    },
  } satisfies ServerSettingsService["Service"];
});

export const layer = Layer.effect(ServerSettingsService, make);

/**
 * Whether the user turned off `server`'s MCP sign-in notice on this environment, or turned the
 * agent's own server of that name off.
 */
export const mcpSignInNoticeDismissed = (
  settings: Option.Option<ServerSettingsService["Service"]>,
  server: string,
) =>
  Option.isNone(settings)
    ? Effect.succeed(false)
    : settings.value.getSettings.pipe(
        Effect.map(
          (current) =>
            current.dismissedMcpSignIns.includes(server) || isAgentMcpServerOff(current, server),
        ),
        Effect.orElseSucceed(() => false),
      );
