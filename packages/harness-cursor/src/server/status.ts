import { resolveHarnessProbeTimeoutMs } from "@xcode/harness-core/server/snapshotProbe";
import type { SDKModel, SDKUser } from "@cursor/sdk";
import type {
  ModelCapabilities,
  HarnessOptionDescriptor,
  ServerHarnessAuth,
  ServerHarnessModel,
  ServerHarnessState,
} from "@xcode/contracts";
import type { CursorSettings } from "../settings.ts";
import { createModelCapabilities } from "@xcode/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { cursorSdkParameterPriority, cursorSdkHarnessOptionId } from "./sdkModel.ts";
import {
  buildBooleanOptionDescriptor,
  buildSelectOptionDescriptor,
  buildServerHarness,
  COMPACT_SLASH_COMMAND,
  harnessModelsFromSettings,
  type ServerHarnessDraft,
} from "@xcode/harness-core/server/snapshotProbe";
import * as CursorSdkCatalog from "./CursorSdkCatalog.ts";

const CURSOR_PRESENTATION = {
  displayName: "Grok Build",
  supportsConversationRollback: true,
  showInteractionModeToggle: true,
} as const;
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

const CURSOR_SDK_CATALOG_TIMEOUT_MS = 15_000;

export const buildInitialCursorHarnessSnapshot = Effect.fn(
  "CursorHarnessStatus.buildInitialCursorHarnessSnapshot",
)(function* (cursorSettings: CursorSettings): Effect.fn.Return<ServerHarnessDraft> {
  const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
  const models = getCursorFallbackModels(cursorSettings);

  if (!cursorSettings.enabled) {
    return buildServerHarness({
      presentation: CURSOR_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Grok Build is disabled in X Code settings.",
      },
    });
  }

  return buildServerHarness({
    presentation: CURSOR_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe: {
      installed: true,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Checking Cursor SDK availability...",
    },
  });
});

function getCursorFallbackModels(
  cursorSettings: Pick<CursorSettings, "customModels">,
): ReadonlyArray<ServerHarnessModel> {
  return harnessModelsFromSettings([], cursorSettings.customModels, EMPTY_CAPABILITIES, "cursor");
}

function toTitleCaseWords(value: string): string {
  const parts: Array<string> = [];
  for (const part of value.split(/[\s_-]+/g)) {
    if (part.length > 0) {
      parts.push(part.charAt(0).toUpperCase() + part.slice(1).toLowerCase());
    }
  }
  return parts.join(" ");
}

function cursorSdkDefaultParameterValue(model: SDKModel, parameterId: string): string | undefined {
  return model.variants
    ?.find((variant) => variant.isDefault)
    ?.params.find((parameter) => parameter.id === parameterId)?.value;
}

export function buildCursorCapabilitiesFromSdkModel(model: SDKModel): ModelCapabilities {
  const seen = new Set<string>();
  const optionDescriptors: Array<HarnessOptionDescriptor> = [];
  const parameters = (model.parameters ?? [])
    .map((parameter, index) => ({ parameter, index }))
    .toSorted(
      (left, right) =>
        cursorSdkParameterPriority(left.parameter.id) -
          cursorSdkParameterPriority(right.parameter.id) || left.index - right.index,
    );
  for (const { parameter } of parameters) {
    const nativeId = parameter.id.trim();
    const id = cursorSdkHarnessOptionId(nativeId);
    if (!nativeId || !id || seen.has(id)) {
      continue;
    }
    seen.add(id);

    const values = parameter.values.flatMap((entry) => {
      const value = entry.value.trim();
      if (!value) {
        return [];
      }
      return [
        {
          value,
          label: entry.displayName?.trim() || value,
        },
      ];
    });
    if (values.length === 0) {
      continue;
    }

    const label = parameter.displayName?.trim() || toTitleCaseWords(id);
    const defaultValue = cursorSdkDefaultParameterValue(model, nativeId);
    const normalizedValues = new Set(values.map((entry) => entry.value.toLowerCase()));
    if (values.length === 2 && normalizedValues.has("true") && normalizedValues.has("false")) {
      if (defaultValue === "true" || defaultValue === "false") {
        optionDescriptors.push(
          buildBooleanOptionDescriptor({
            id,
            label,
            currentValue: defaultValue === "true",
          }),
        );
      } else {
        optionDescriptors.push(buildBooleanOptionDescriptor({ id, label }));
      }
      continue;
    }

    optionDescriptors.push(
      buildSelectOptionDescriptor({
        id,
        label,
        options: values.map((entry) => ({
          ...entry,
          ...(entry.value === defaultValue ? { isDefault: true } : {}),
        })),
      }),
    );
  }

  return createModelCapabilities({ optionDescriptors });
}

export function buildCursorDiscoveredModelsFromSdk(
  models: ReadonlyArray<SDKModel>,
): ReadonlyArray<ServerHarnessModel> {
  const seen = new Set<string>();
  return models.flatMap((model) => {
    const slug = model.id.trim();
    const name = model.displayName.trim();
    if (!slug || !name || seen.has(slug)) {
      return [];
    }
    seen.add(slug);
    const aliases = model.aliases?.map((alias) => alias.trim()).filter(Boolean) ?? [];
    return [
      {
        slug,
        name,
        ...(aliases.length > 0 ? { aliases } : {}),
        provider: "cursor",
        isCustom: false,
        capabilities: buildCursorCapabilitiesFromSdkModel(model),
      } satisfies ServerHarnessModel,
    ];
  });
}

function cursorSdkAuth(user: SDKUser | undefined, type: "api-key" | "browser"): ServerHarnessAuth {
  const email = user?.userEmail?.trim();
  const apiKeyName = user?.apiKeyName.trim();
  return {
    status: "authenticated",
    type,
    label:
      type === "browser"
        ? "Grok Build account"
        : apiKeyName
          ? `Grok Build API key (${apiKeyName})`
          : "Grok Build API key",
    ...(email ? { email } : {}),
  };
}

interface CursorHarnessProbeResult {
  readonly version: string | null;
  readonly status: Exclude<ServerHarnessState, "disabled">;
  readonly auth: ServerHarnessAuth;
  readonly message?: string;
}

function joinHarnessMessages(...messages: ReadonlyArray<string | undefined>): string | undefined {
  const parts: Array<string> = [];
  for (const message of messages) {
    const trimmed = message?.trim();
    if (trimmed) {
      parts.push(trimmed);
    }
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

export function buildCursorHarnessSnapshot(input: {
  readonly checkedAt: string;
  readonly cursorSettings: CursorSettings;
  readonly parsed: CursorHarnessProbeResult;
  readonly discoveredModels?: ReadonlyArray<ServerHarnessModel>;
  readonly discoveryWarning?: string;
}): ServerHarnessDraft {
  const message = joinHarnessMessages(input.parsed.message, input.discoveryWarning);
  return buildServerHarness({
    presentation: CURSOR_PRESENTATION,
    enabled: input.cursorSettings.enabled,
    checkedAt: input.checkedAt,
    models: harnessModelsFromSettings(
      input.discoveredModels ?? [],
      input.cursorSettings.customModels,
      EMPTY_CAPABILITIES,
      "cursor",
    ),
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe: {
      installed: true,
      version: input.parsed.version,
      status:
        input.discoveryWarning && input.parsed.status === "ready" ? "warning" : input.parsed.status,
      auth: input.parsed.auth,
      ...(message ? { message } : {}),
    },
  });
}

export const checkCursorHarnessStatus = Effect.fn("checkCursorHarnessStatus")(function* (
  cursorSettings: CursorSettings,
  environment?: NodeJS.ProcessEnv,
  authenticationType: "api-key" | "browser" = "api-key",
): Effect.fn.Return<ServerHarnessDraft, never, CursorSdkCatalog.CursorSdkCatalog> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = getCursorFallbackModels(cursorSettings);

  if (!cursorSettings.enabled) {
    return buildServerHarness({
      presentation: CURSOR_PRESENTATION,
      enabled: false,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Grok Build is disabled in X Code settings.",
      },
    });
  }

  const sdkApiKey = environment?.CURSOR_API_KEY?.trim();
  if (!sdkApiKey) {
    return buildServerHarness({
      presentation: CURSOR_PRESENTATION,
      enabled: cursorSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Sign in with Grok Build or add CURSOR_API_KEY in provider settings.",
      },
    });
  }

  const sdkCatalog = yield* CursorSdkCatalog.CursorSdkCatalog;
  const timeoutMs = resolveHarnessProbeTimeoutMs(
    "cursor",
    CURSOR_SDK_CATALOG_TIMEOUT_MS,
    environment,
  );
  const readCatalog = Effect.suspend(() => sdkCatalog.read(sdkApiKey)).pipe(
    Effect.timeoutOption(timeoutMs),
  );
  // api.cursor.com latency is intermittent; one slow read should not flip the provider to error.
  const catalogResult = yield* readCatalog.pipe(
    Effect.filterOrElse(Option.isSome, () => readCatalog),
    Effect.result,
  );

  if (Result.isFailure(catalogResult)) {
    yield* Effect.logWarning("Cursor SDK catalog probe failed", {
      cause: catalogResult.failure.cause,
    });
    const failure = catalogResult.failure;
    let message = "Cursor SDK catalog request failed. Check server logs for details.";
    if (failure.authenticationFailure) {
      message =
        authenticationType === "browser"
          ? "Grok Build sign-in expired or was rejected. Sign in again in provider settings."
          : "Cursor SDK authentication failed. Check CURSOR_API_KEY.";
    } else if (failure.planRequired) {
      message =
        authenticationType === "browser"
          ? "Grok Build needs a paid plan to run in X Code. Upgrade this account or sign in with a different one."
          : "Grok Build needs a paid plan to run in X Code. Upgrade the account that owns CURSOR_API_KEY or use a key from a paid account.";
    }
    return buildServerHarness({
      presentation: CURSOR_PRESENTATION,
      enabled: cursorSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: failure.authenticationFailure ? "unauthenticated" : "unknown" },
        message,
      },
    });
  }

  if (Option.isNone(catalogResult.success)) {
    return buildServerHarness({
      presentation: CURSOR_PRESENTATION,
      enabled: cursorSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: `Cursor SDK catalog request timed out after ${timeoutMs}ms.`,
      },
    });
  }

  const snapshot = catalogResult.success.value;
  const discoveredModels = buildCursorDiscoveredModelsFromSdk(snapshot.models);
  return buildCursorHarnessSnapshot({
    checkedAt,
    cursorSettings,
    parsed: {
      version: null,
      status: "ready",
      auth: cursorSdkAuth(snapshot.user, authenticationType),
    },
    discoveredModels,
    ...(discoveredModels.length === 0
      ? { discoveryWarning: "Cursor SDK model discovery returned no built-in models." }
      : {}),
  });
});
