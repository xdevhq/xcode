import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import {
  AUTOMATION_EVENT_SCHEDULES_CAPABILITY,
  CLIENT_CAPABILITIES_QUERY_PARAM,
  GENERIC_WEBHOOK_DESTINATIONS_CAPABILITY,
  HTTP_USAGE_LIMIT_SOURCES_CAPABILITY,
  COMMAND_USAGE_LIMIT_SOURCES_CAPABILITY,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  SETTINGS_SECRET_REFERENCES_CAPABILITY,
  type ExecutionEnvironmentDescriptor,
} from "@xcode/contracts";

import { ConnectionBlockedError } from "./model.ts";

export function orchestrationProtocolCompatibilityError(
  descriptor: ExecutionEnvironmentDescriptor,
): ConnectionBlockedError | null {
  // Servers shipped before negotiation use the original wire protocol.
  const serverProtocolVersion = descriptor.orchestrationProtocolVersion ?? 1;
  if (serverProtocolVersion === ORCHESTRATION_PROTOCOL_VERSION) {
    return null;
  }
  return serverProtocolVersion > ORCHESTRATION_PROTOCOL_VERSION
    ? new ConnectionBlockedError({
        reason: "unsupported",
        ...translatableDetail(
          msg`This client is not supported by this server. Update your app or use a compatible release to connect to ${{ host: descriptor.label }}.`,
        ),
      })
    : new ConnectionBlockedError({
        reason: "unsupported",
        ...translatableDetail(
          msg`This client requires a newer server. Update X Code on ${{ host: descriptor.label }} to connect.`,
        ),
        ...(canSelfUpdate(descriptor) ? { serverUpdateRequired: true } : {}),
      });
}

function canSelfUpdate(descriptor: ExecutionEnvironmentDescriptor): boolean {
  const { serverSelfUpdate, desktopAppUpdate } = descriptor.capabilities;
  return (
    serverSelfUpdate !== undefined &&
    (serverSelfUpdate !== "desktop-managed" || desktopAppUpdate === true)
  );
}

export function appendOrchestrationProtocol(socketUrl: string): string {
  const url = new URL(socketUrl);
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
  url.searchParams.set(
    CLIENT_CAPABILITIES_QUERY_PARAM,
    [
      SETTINGS_SECRET_REFERENCES_CAPABILITY,
      HTTP_USAGE_LIMIT_SOURCES_CAPABILITY,
      GENERIC_WEBHOOK_DESTINATIONS_CAPABILITY,
      COMMAND_USAGE_LIMIT_SOURCES_CAPABILITY,
      AUTOMATION_EVENT_SCHEDULES_CAPABILITY,
    ].join(","),
  );
  return url.toString();
}
