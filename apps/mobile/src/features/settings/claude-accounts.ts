import { msg } from "gt-react-native";
import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@xcode/client-runtime/harness-instance-ids";
import {
  defaultInstanceIdForDriver,
  isManagedSettingPath,
  HarnessDriverKind,
  HarnessInstanceId,
  type ManagedPolicySummary,
  type HarnessInstanceConfig,
  type HarnessInstanceMutation,
  type ServerSettings,
} from "@xcode/contracts";

import { m } from "../../i18n/messages";

export const CLAUDE_DRIVER = HarnessDriverKind.make("claudeAgent");
export const DEFAULT_CLAUDE_INSTANCE_ID = defaultInstanceIdForDriver(CLAUDE_DRIVER);

export interface ClaudeAccountDraft {
  readonly name: string;
  readonly configDir: string;
}

function configRecord(instance: HarnessInstanceConfig | undefined): Record<string, unknown> {
  const config = instance?.config;
  return config !== null && typeof config === "object" ? (config as Record<string, unknown>) : {};
}

export function claudeConfigDir(instance: HarnessInstanceConfig | undefined): string {
  const homePath = configRecord(instance).homePath;
  return typeof homePath === "string" ? homePath : "";
}

/** Adds a Claude instance (`instanceId` null) or edits one, keeping every field the form doesn't show. */
export function planClaudeAccountSave(input: {
  readonly harnessInstances: ServerSettings["harnessInstances"];
  readonly policy: ManagedPolicySummary | undefined;
  readonly instanceId: HarnessInstanceId | null;
  readonly draft: ClaudeAccountDraft;
}): { readonly mutation: HarnessInstanceMutation } | { readonly error: string } {
  const name = input.draft.name.trim();
  const configDir = input.draft.configDir.trim();
  const adding = input.instanceId === null;
  if (adding && name.length === 0) return { error: m(msg("Enter a name for this account.")) };
  if (adding && configDir.length === 0) {
    return {
      error: m(
        msg("Enter the {provider} config folder this account is signed in with.", {
          provider: "Claude",
        }),
      ),
    };
  }
  const instanceId =
    input.instanceId ??
    HarnessInstanceId.make(
      deriveAvailableInstanceId(
        (label) => deriveInstanceId(CLAUDE_DRIVER, label) || CLAUDE_DRIVER,
        name,
        new Set([DEFAULT_CLAUDE_INSTANCE_ID, ...Object.keys(input.harnessInstances)]),
      ),
    );
  if (input.policy && isManagedSettingPath(input.policy, `harnessInstances.${instanceId}`)) {
    return {
      error: m(msg("Managed by {organization}.", { organization: input.policy.organization })),
    };
  }
  const current: HarnessInstanceConfig = Object.hasOwn(input.harnessInstances, instanceId)
    ? input.harnessInstances[instanceId]!
    : { driver: CLAUDE_DRIVER };
  const { displayName: _displayName, config: _config, ...rest } = current;
  const { homePath: _homePath, ...config } = configRecord(current);
  const nextConfig = configDir ? { ...config, homePath: configDir } : config;
  const instance: HarnessInstanceConfig = {
    ...rest,
    ...(adding ? { enabled: true } : {}),
    ...(name ? { displayName: name } : {}),
    ...(Object.keys(nextConfig).length > 0 ? { config: nextConfig } : {}),
  };
  return {
    mutation: { operation: adding ? "create" : "upsert", instanceId, instance },
  };
}
