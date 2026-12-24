import {
  AntigravitySettings,
  ClaudeSettings,
  CloudSpeechCredentials,
  CodexSettings,
  EasDeviceHostConfig,
  type HarnessInstanceConfig,
  type HarnessInstanceId,
  type ServerSettings,
  type SettingsSecretValue,
  SimlockDeviceHostConfig,
  SECRET_REDACTED,
  TextGeneratorConfig,
  UsageLimitSourceConfig,
  type UsageLimitSourceId,
  isSecretReference,
  secretSettingsFields,
} from "@xcode/contracts";
import * as Predicate from "effect/Predicate";
import { acpRegistryClient } from "@xcode/harness-acp-registry/client";
import { cursorClient } from "@xcode/harness-cursor/client";
import { kiroClient } from "@xcode/harness-kiro/client";
import { museClient } from "@xcode/harness-muse/client";
import { openCodeClient } from "@xcode/harness-opencode/client";
import { ompClient } from "@xcode/harness-omp/client";
import { piClient } from "@xcode/harness-pi/client";
import {
  readSecretFieldValues,
  SOURCE_CONTROL_HOST_SECRET_FIELDS,
  sourceControlHostSecretName,
  writeSecretFieldValues,
} from "./sourceControl/sourceControlHostSecrets.ts";

export { SECRET_REDACTED };
export const NOTIFICATION_SIGNING_KEY_PREFIX = "notification-signing-key-";

const harnessSecretFields = new Map([
  ["codex", secretSettingsFields(CodexSettings)],
  ["claudeAgent", secretSettingsFields(ClaudeSettings)],
  ["antigravity", secretSettingsFields(AntigravitySettings)],
  ...[
    cursorClient,
    kiroClient,
    museClient,
    openCodeClient,
    piClient,
    ompClient,
    acpRegistryClient,
  ].map(
    (definition) =>
      [definition.driverKind, secretSettingsFields(definition.settingsSchema)] as const,
  ),
]);
const usageLimitSecretFields = secretSettingsFields(UsageLimitSourceConfig);
const textGeneratorSecretFields = secretSettingsFields(TextGeneratorConfig);
const voiceSecretFields = secretSettingsFields(CloudSpeechCredentials);
const easDeviceHostSecretFields = secretSettingsFields(EasDeviceHostConfig);
const simlockDeviceHostSecretFields = secretSettingsFields(SimlockDeviceHostConfig);
const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");

export interface SettingsSecret {
  readonly secretName: string;
  readonly kind: "field" | "environment";
  readonly value: string;
  readonly redacted: boolean;
  readonly sensitive: boolean;
  readonly harnessInstanceId?: string;
  readonly environmentVariable?: string;
}

type SecretValue = Pick<SettingsSecret, "value" | "redacted">;
type SecretSlotName = (field: string, serverHost: string | null) => string;
type SecretFieldsMapper = (
  fields: Readonly<Record<string, unknown>>,
  secretFields: ReadonlyArray<string>,
  name: SecretSlotName,
) => Record<string, unknown>;
type HarnessEnvironment = NonNullable<HarnessInstanceConfig["environment"]>;

export function mapSettingsSecrets(
  settings: ServerSettings,
  map: (secret: SettingsSecret) => SecretValue,
): ServerSettings {
  const mapFields: SecretFieldsMapper = (fields, secretFields, name) => {
    const next = { ...fields };
    for (const field of secretFields) {
      if (!(field in next) || isSecretReference(next[field])) continue;
      next[field] = writeSecretFieldValues(
        next[field],
        readSecretFieldValues(next[field]).map(([serverHost, value]) => {
          const result = map({
            secretName: name(field, serverHost),
            kind: "field",
            value,
            redacted: value === SECRET_REDACTED,
            sensitive: true,
          });
          return [serverHost, result.redacted ? SECRET_REDACTED : result.value] as const;
        }),
      );
    }
    return next;
  };

  return mapSecretFieldGroups(settings, mapFields, (instanceId, environment) =>
    environment.map((variable) => {
      const { valueRedacted: _omit, ...rest } = variable;
      // A secret reference is not itself secret; storage sees the value cleared.
      const reference = typeof variable.value === "string" ? undefined : variable.value;
      const result = map({
        secretName: `harness-env-${encode(instanceId)}-${encode(variable.name)}`,
        kind: "environment",
        value: typeof variable.value === "string" ? variable.value : "",
        redacted: reference === undefined && variable.valueRedacted === true,
        sensitive: variable.sensitive,
        harnessInstanceId: instanceId,
        environmentVariable: variable.name,
      });
      if (reference !== undefined) return { ...rest, value: reference };
      return {
        ...rest,
        value: result.value,
        ...(result.redacted ? { valueRedacted: true } : {}),
      };
    }),
  );
}

/**
 * Maps each value a secret field holds, literal or reference, with the secret name of its slot.
 * Provider environment variables are left as they are.
 */
export function mapSettingsSecretValues(
  settings: ServerSettings,
  map: (value: SettingsSecretValue, secretName: string) => SettingsSecretValue,
): ServerSettings {
  const mapValue = (value: unknown, secretName: string) =>
    typeof value === "string" || isSecretReference(value) ? map(value, secretName) : value;
  return mapSecretFieldGroups(settings, (fields, secretFields, name) => {
    const next = { ...fields };
    for (const field of secretFields) {
      if (!(field in next)) continue;
      const value = next[field];
      next[field] =
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        !isSecretReference(value)
          ? Object.fromEntries(
              Object.entries(value).map(([serverHost, entry]) => [
                serverHost,
                mapValue(entry, name(field, serverHost.trim().toLowerCase())),
              ]),
            )
          : mapValue(value, name(field, null));
    }
    return next;
  });
}

function mapSecretFieldGroups(
  settings: ServerSettings,
  mapFields: SecretFieldsMapper,
  mapEnvironment: (instanceId: string, environment: HarnessEnvironment) => HarnessEnvironment = (
    _instanceId,
    environment,
  ) => environment,
): ServerSettings {
  const harnessInstances = Object.fromEntries(
    Object.entries(settings.harnessInstances).map(([instanceId, instance]) => {
      const config = instance.config;
      return [
        instanceId,
        {
          ...instance,
          ...(config !== null && typeof config === "object" && !Array.isArray(config)
            ? {
                config: mapFields(
                  config as Record<string, unknown>,
                  harnessSecretFields.get(instance.driver) ?? [],
                  (field, serverHost) =>
                    `harness-config-${encode(instanceId)}-${encode(instance.driver)}-${encode(field)}` +
                    (serverHost === null ? "" : `-${encode(serverHost)}`),
                ),
              }
            : {}),
          ...(instance.environment
            ? { environment: mapEnvironment(instanceId, instance.environment) }
            : {}),
        },
      ];
    }),
  );

  const sourceControlHosts = Object.fromEntries(
    Object.entries(settings.sourceControlHosts).map(([kind, fields]) => [
      kind,
      mapFields(fields, SOURCE_CONTROL_HOST_SECRET_FIELDS.get(kind) ?? [], (field, serverHost) =>
        sourceControlHostSecretName({ kind, field, serverHost }),
      ),
    ]),
  ) as ServerSettings["sourceControlHosts"];

  const usageLimitSources = Object.fromEntries(
    Object.entries(settings.usageLimitSources).map(([id, source]) => [
      id,
      mapFields(
        source,
        usageLimitSecretFields,
        (field, serverHost) =>
          `usage-limit-source-${encode(id)}` +
          (field === "managementKey" && serverHost === null
            ? ""
            : `-${encode(field)}${serverHost === null ? "" : `-${encode(serverHost)}`}`),
      ),
    ]),
  ) as ServerSettings["usageLimitSources"];

  const textGenerators = Object.fromEntries(
    Object.entries(settings.textGenerators).map(([id, generator]) => [
      id,
      mapFields(
        generator,
        textGeneratorSecretFields,
        (field, serverHost) =>
          `text-generator-${encode(id)}-${encode(field)}` +
          (serverHost === null ? "" : `-${encode(serverHost)}`),
      ),
    ]),
  ) as ServerSettings["textGenerators"];

  const easDeviceHosts = settings.easDeviceHosts.map(
    (host) =>
      mapFields(
        host,
        easDeviceHostSecretFields,
        (field, serverHost) =>
          `device-host-${encode(host.id)}-${encode(field)}` +
          (serverHost === null ? "" : `-${encode(serverHost)}`),
      ) as EasDeviceHostConfig,
  );

  const externalNotifications = {
    destinations: settings.externalNotifications.destinations.map(
      (destination) =>
        mapFields(destination, ["webhookUrl", "signingKey"], (field) =>
          field === "webhookUrl"
            ? `notification-webhook-${encode(destination.id)}`
            : `${NOTIFICATION_SIGNING_KEY_PREFIX}${encode(destination.id)}`,
        ) as typeof destination,
    ),
  };
  const imessage = settings.notificationChannels?.imessage;
  // Its own prefix: an Expo and a Simlock host may share an id.
  const simlockDeviceHosts = settings.simlockDeviceHosts.map(
    (host) =>
      mapFields(
        host,
        simlockDeviceHostSecretFields,
        (field, serverHost) =>
          `simlock-device-host-${encode(host.id)}-${encode(field)}` +
          (serverHost === null ? "" : `-${encode(serverHost)}`),
      ) as SimlockDeviceHostConfig,
  );

  return {
    ...settings,
    cloudSpeechCredentials: mapFields(
      settings.cloudSpeechCredentials,
      voiceSecretFields,
      (provider) => `voice-cloud-${provider}`,
    ) as ServerSettings["cloudSpeechCredentials"],
    harnessInstances,
    sourceControlHosts,
    usageLimitSources,
    textGenerators,
    easDeviceHosts,
    simlockDeviceHosts,
    externalNotifications,
    ...(imessage === undefined
      ? {}
      : {
          notificationChannels: {
            imessage: mapFields(
              imessage,
              ["apiKey", "signingSecret", "webhookToken"],
              (field) => `notification-channel-imessage-${field}`,
            ) as typeof imessage,
          },
        }),
  };
}

/**
 * `next` with every secret reference to a secret provider that `current` has and `next` dropped
 * unset: a credential field becomes empty, and a provider variable holding one is removed.
 */
export function withoutRemovedSecretProviderReferences(
  current: ServerSettings,
  next: ServerSettings,
): ServerSettings {
  const removed = new Set(
    Object.keys(current.secretProviders).filter((id) => !Object.hasOwn(next.secretProviders, id)),
  );
  if (removed.size === 0) return next;
  const isRemoved = (value: unknown) => isSecretReference(value) && removed.has(value.provider);
  const fields = mapSettingsSecretValues(next, (value) => (isRemoved(value) ? "" : value));
  return {
    ...fields,
    harnessInstances: Object.fromEntries(
      Object.entries(fields.harnessInstances).map(([instanceId, instance]) => [
        instanceId,
        instance.environment?.some((variable) => isRemoved(variable.value))
          ? {
              ...instance,
              environment: instance.environment.filter((variable) => !isRemoved(variable.value)),
            }
          : instance,
      ]),
    ),
  };
}

/** A URL in the form two spellings of one address share: `URL` normalization, no trailing slash on the path. */
const destination = (url: unknown) => {
  if (typeof url !== "string" || !URL.canParse(url)) return url;
  const parsed = new URL(url);
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.href;
};

/** Per provider driver, the config field holding a secret and the one naming where it is sent. */
const harnessSecretDestinations = new Map<string, readonly [secret: string, url: string]>([
  [openCodeClient.driverKind, ["serverPassword", "serverUrl"]],
]);

/**
 * `next` with a kept secret cleared when the address it is sent to changed: a saved secret goes
 * only to the address it was saved for. A newly entered secret stays.
 */
export function withoutRedirectedSecrets(
  current: ServerSettings,
  next: ServerSettings,
): ServerSettings {
  const kept = (secret: unknown, saved: unknown) =>
    secret === SECRET_REDACTED ||
    (isSecretReference(secret) &&
      isSecretReference(saved) &&
      secret.provider === saved.provider &&
      secret.reference === saved.reference);
  const rebound = <T extends object>(
    entry: T,
    previous: object | null | undefined,
    secret: string,
    url: string,
  ): T => {
    if (previous === null || previous === undefined) return entry;
    const fields = entry as Readonly<Record<string, unknown>>;
    const saved = previous as Readonly<Record<string, unknown>>;
    return destination(saved[url]) !== destination(fields[url]) &&
      kept(fields[secret], saved[secret])
      ? { ...entry, [secret]: "" }
      : entry;
  };
  const simlockHosts = new Map(current.simlockDeviceHosts.map((host) => [host.id, host]));
  const imessage = next.notificationChannels?.imessage;
  const previousImessage = current.notificationChannels?.imessage;
  return {
    ...next,
    harnessInstances: Object.fromEntries(
      Object.entries(next.harnessInstances).map(([instanceId, instance]) => {
        const fields = harnessSecretDestinations.get(instance.driver);
        const previous = current.harnessInstances[instanceId as HarnessInstanceId];
        return [
          instanceId,
          fields !== undefined &&
          previous?.driver === instance.driver &&
          Predicate.isObject(instance.config) &&
          Predicate.isObject(previous.config)
            ? { ...instance, config: rebound(instance.config, previous.config, ...fields) }
            : instance,
        ];
      }),
    ) as ServerSettings["harnessInstances"],
    usageLimitSources: Object.fromEntries(
      Object.entries(next.usageLimitSources).map(([id, source]) => {
        const previous = current.usageLimitSources[id as UsageLimitSourceId];
        if (source.kind !== "command") {
          return [id, rebound(source, previous, "managementKey", "url")];
        }
        // A command source's token goes to the program it runs, so a new program or argument list is a new address.
        const moved =
          previous !== undefined &&
          (previous.kind !== "command" ||
            previous.command !== source.command ||
            JSON.stringify(previous.args ?? []) !== JSON.stringify(source.args ?? []));
        return [
          id,
          moved && kept(source.managementKey, previous.managementKey)
            ? { ...source, managementKey: "" }
            : source,
        ];
      }),
    ) as ServerSettings["usageLimitSources"],
    textGenerators: Object.fromEntries(
      Object.entries(next.textGenerators).map(([id, generator]) => [
        id,
        rebound(generator, current.textGenerators[id as HarnessInstanceId], "apiKey", "baseUrl"),
      ]),
    ) as ServerSettings["textGenerators"],
    simlockDeviceHosts: next.simlockDeviceHosts.map((host) =>
      rebound(host, simlockHosts.get(host.id), "agentToken", "gatewayUrl"),
    ),
    ...(imessage !== undefined &&
    previousImessage !== undefined &&
    destination(imessage.url) !== destination(previousImessage.url)
      ? {
          notificationChannels: {
            imessage:
              imessage.apiKey === previousImessage.apiKey
                ? { ...imessage, apiKey: "" }
                : rebound(imessage, previousImessage, "apiKey", "url"),
          },
        }
      : {}),
  };
}
