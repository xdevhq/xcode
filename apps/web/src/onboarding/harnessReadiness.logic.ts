import { isHarnessCheckPending } from "@xcode/client-runtime/state/harness-instance-display";
import {
  ClaudeSettings,
  CodexSettings,
  type ExecutionEnvironmentPlatformOs,
  type ServerHarness,
  type ServerSettings,
} from "@xcode/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
const SAFE_SHELL_BINARY_PATTERN = /^[A-Za-z0-9_./:\\-]+$/;

function quoteHarnessBinary(
  binaryPath: string,
  fallback: string,
  platform: ExecutionEnvironmentPlatformOs,
): string {
  if (
    SAFE_SHELL_BINARY_PATTERN.test(binaryPath) &&
    (platform === "windows" || !binaryPath.includes("\\"))
  ) {
    return binaryPath;
  }
  if (platform === "windows") return `& '${binaryPath.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
  if (platform === "darwin" || platform === "linux") {
    if (binaryPath.startsWith("~/") || binaryPath.startsWith("~\\")) {
      return `~/'${binaryPath.slice(2).replaceAll("'", `'"'"'`)}'`;
    }
    return `'${binaryPath.replaceAll("'", `'"'"'`)}'`;
  }
  return fallback;
}

export function getOnboardingHarnessState(harness: ServerHarness | undefined) {
  if (harness === undefined) return "checking";
  if (!harness.enabled || harness.status === "disabled") return "disabled";
  if (isHarnessCheckPending(harness)) return "checking";
  if (!harness.installed) return "install";
  if (harness.auth.status === "unauthenticated") return "signIn";
  if (harness.status === "ready") return "ready";
  return "attention";
}

/** The terminal sign-in command for Claude Code and Codex; other agents have none. */
export function resolveOnboardingHarnessLoginCommand(
  harness: ServerHarness,
  settings: ServerSettings,
  platform: ExecutionEnvironmentPlatformOs,
): string | null {
  const instance = settings.harnessInstances[harness.instanceId];

  if (harness.driver === "claudeAgent") {
    const config = decodeClaudeSettings(instance?.config ?? {});
    const binaryPath = Option.isSome(config) ? config.value.binaryPath : "claude";
    return `${quoteHarnessBinary(binaryPath, "claude", platform)} auth login`;
  }

  if (harness.driver === "codex") {
    const config = decodeCodexSettings(instance?.config ?? {});
    const binaryPath = Option.isSome(config) ? config.value.binaryPath : "codex";
    return `${quoteHarnessBinary(binaryPath, "codex", platform)} login`;
  }

  return null;
}
