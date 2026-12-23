import {
  AuthAccessTokenType,
  type AuthClientPresentationMetadata,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  type ClientConnectionMethod,
  type AuthEnvironmentScope,
  type AuthWebSocketTicketResult,
  type AuthWebSocketTicketUse,
} from "@xcode/contracts";
import { encodeOAuthScope } from "@xcode/shared/oauthScope";
import { hashTelemetryId } from "@xcode/shared/telemetryId";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import {
  executeEnvironmentHttpRequest,
  hedgeIdempotentRequest,
  makeEnvironmentHttpApiGroupClient,
  RemoteEnvironmentAuthUndeclaredStatusError,
  type RemoteEnvironmentRequestError,
} from "../rpc/http.ts";

export { RemoteEnvironmentAuthUndeclaredStatusError } from "../rpc/http.ts";
export type RemoteEnvironmentAuthError = RemoteEnvironmentRequestError;

const DEFAULT_REMOTE_REQUEST_TIMEOUT_MS = 10_000;
const isUndeclaredStatusError = Schema.is(RemoteEnvironmentAuthUndeclaredStatusError);

const clientMetadataTokenExchangeFields = (
  clientMetadata: AuthClientPresentationMetadata | undefined,
) => {
  const displayOs = clientMetadata?.os;
  return {
    ...(clientMetadata?.label ? { client_label: clientMetadata.label } : {}),
    ...(clientMetadata?.deviceType ? { client_device_type: clientMetadata.deviceType } : {}),
    ...(displayOs && displayOs !== "unknown" && displayOs !== "other"
      ? { client_os: displayOs }
      : {}),
  };
};

const CLIENT_ANALYTICS_PARAMS = [
  "clientSurface",
  "clientAppVersion",
  "clientDeviceType",
  "clientOs",
  "clientBrowser",
  "clientOsMajorVersion",
  "clientDeviceModel",
  "connectionMethod",
  "clientLabs",
  "clientDevice",
] as const;

/** Only analytics uses these fields. A remote host can have a different telemetry level. */
export const appendClientAnalyticsParams = Effect.fnUntraced(function* (
  url: URL,
  clientMetadata: AuthClientPresentationMetadata | undefined,
  connectionMethod?: ClientConnectionMethod,
) {
  const analytics = yield* ClientCapabilities.AnalyticsDevice;
  if (analytics.enabled?.() === false) return;
  const set = (name: (typeof CLIENT_ANALYTICS_PARAMS)[number], value: string) =>
    url.searchParams.set(name, value);
  const device = yield* analytics.id;
  // The user may have turned telemetry off while the device read secure storage.
  if (analytics.enabled?.() === false) return;

  if (clientMetadata?.surface) {
    set("clientSurface", clientMetadata.surface);
  }
  if (clientMetadata?.appVersion) {
    set("clientAppVersion", clientMetadata.appVersion);
  }
  if (clientMetadata?.deviceType) {
    const deviceType =
      clientMetadata.deviceType === "mobile"
        ? "phone"
        : clientMetadata.deviceType === "desktop" || clientMetadata.deviceType === "tablet"
          ? clientMetadata.deviceType
          : "unknown";
    set("clientDeviceType", deviceType);
  }
  if (clientMetadata?.os) {
    set("clientOs", clientMetadata.os);
  }
  if (clientMetadata?.surface === "web") {
    if (clientMetadata.browser) {
      set("clientBrowser", clientMetadata.browser);
    }
  }
  if (clientMetadata?.surface === "mobile") {
    if (clientMetadata.osMajorVersion !== undefined) {
      set("clientOsMajorVersion", String(clientMetadata.osMajorVersion));
    }
    if (clientMetadata.deviceModel) {
      set("clientDeviceModel", clientMetadata.deviceModel);
    }
  }
  if (connectionMethod) {
    set("connectionMethod", connectionMethod);
  }
  const labs = analytics.labs?.() ?? [];
  if (labs.length > 0) {
    set("clientLabs", labs.join(","));
  }
  if (Option.isSome(device)) {
    set("clientDevice", hashTelemetryId(device.value));
  }
});

/**
 * A socket URL as this device's telemetry level allows it now. The level can drop between the
 * time the URL is built and the time the socket opens.
 */
export const currentClientAnalyticsParams = Effect.fnUntraced(function* (socketUrl: string) {
  const analytics = yield* ClientCapabilities.AnalyticsDevice;
  const url = new URL(socketUrl);
  if (analytics.enabled?.() === false) {
    for (const name of CLIENT_ANALYTICS_PARAMS) url.searchParams.delete(name);
  } else {
    // The toggles can change after the URL is built, so the list is the current one.
    const labs = analytics.labs?.() ?? [];
    if (labs.length > 0) url.searchParams.set("clientLabs", labs.join(","));
    else url.searchParams.delete("clientLabs");
  }
  return url.toString();
});

export const bootstrapRemoteBearerSession = Effect.fn(
  "clientRuntime.authorization.bootstrapRemoteBearerSession",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly credential: string;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly clientMetadata?: AuthClientPresentationMetadata;
  readonly timeoutMs?: number;
}) {
  const client = yield* makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "auth");
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(input.httpBaseUrl, "/oauth/token"),
    input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    client.token({
      headers: {},
      payload: {
        grant_type: AuthTokenExchangeGrantType,
        subject_token: input.credential,
        subject_token_type: AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
        ...(input.scopes ? { scope: encodeOAuthScope(input.scopes) } : {}),
        ...clientMetadataTokenExchangeFields(input.clientMetadata),
      },
    }),
  );
});

export const fetchRemoteSessionState = Effect.fn(
  "clientRuntime.authorization.fetchRemoteSessionState",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly bearerToken: string;
  readonly timeoutMs?: number;
}) {
  const client = yield* makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "auth");
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(input.httpBaseUrl, "/api/auth/session"),
    input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    client.session({
      headers: {
        authorization: `Bearer ${input.bearerToken}`,
      },
    }),
  );
});

const webSocketTicketPath = (use: AuthWebSocketTicketUse | undefined) =>
  use === undefined ? "/api/auth/websocket-ticket" : `/api/auth/websocket-ticket/${use}`;

/**
 * A server that predates ticket audiences has no `/:use` route and answers 404.
 * Its tickets are the unbound kind it always issued, so the bare path is the
 * right request there, not an error.
 */
export const issueWebSocketTicketWithFallback = <E, R>(
  use: AuthWebSocketTicketUse | undefined,
  issue: (
    use: AuthWebSocketTicketUse | undefined,
  ) => Effect.Effect<AuthWebSocketTicketResult, E, R>,
) =>
  use === undefined
    ? issue(use)
    : issue(use).pipe(
        Effect.catchIf(
          (error) => isUndeclaredStatusError(error) && error.status === 404,
          () => issue(undefined),
        ),
      );

export const issueRemoteWebSocketTicket = Effect.fn(
  "clientRuntime.authorization.issueRemoteWebSocketTicket",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly bearerToken: string;
  readonly use?: AuthWebSocketTicketUse;
  readonly timeoutMs?: number;
}) {
  const client = yield* makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "auth");
  const headers = { authorization: `Bearer ${input.bearerToken}` };
  return yield* issueWebSocketTicketWithFallback(input.use, (use) =>
    executeEnvironmentHttpRequest(
      environmentEndpointUrl(input.httpBaseUrl, webSocketTicketPath(use)),
      input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
      // Bearer tickets are stateless and short-lived, so an unused duplicate is harmless.
      hedgeIdempotentRequest(
        use === undefined
          ? client.webSocketTicket({ headers })
          : client.webSocketTicketFor({ headers, params: { use } }),
      ),
    ),
  );
});

export function rpcSocketUrl(wsBaseUrl: string): URL {
  const url = new URL(wsBaseUrl);
  if (url.pathname === "" || url.pathname === "/") {
    url.pathname = "/ws";
  }
  return url;
}

export const resolveDirectBearerWebSocketConnection = Effect.fn(
  "clientRuntime.authorization.resolveDirectBearerWebSocketConnection",
)(function* (input: {
  readonly wsBaseUrl: string;
  readonly bearerToken: string;
  readonly clientMetadata?: AuthClientPresentationMetadata;
  readonly connectionMethod?: ClientConnectionMethod;
}) {
  const url = rpcSocketUrl(input.wsBaseUrl);
  yield* appendClientAnalyticsParams(url, input.clientMetadata, input.connectionMethod);
  return {
    socketUrl: url.toString(),
    socketHeaders: { authorization: `Bearer ${input.bearerToken}` },
  };
});

export const resolveRemoteWebSocketConnectionUrl = Effect.fn(
  "clientRuntime.authorization.resolveRemoteWebSocketConnectionUrl",
)(function* (input: {
  readonly wsBaseUrl: string;
  readonly httpBaseUrl: string;
  readonly bearerToken: string;
  readonly clientMetadata?: AuthClientPresentationMetadata;
  readonly connectionMethod?: ClientConnectionMethod;
  readonly timeoutMs?: number;
}) {
  const issued = yield* issueRemoteWebSocketTicket({
    httpBaseUrl: input.httpBaseUrl,
    bearerToken: input.bearerToken,
    use: "rpc",
    ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
  });

  const url = rpcSocketUrl(input.wsBaseUrl);
  url.searchParams.set("wsTicket", Redacted.value(issued.ticket));
  yield* appendClientAnalyticsParams(url, input.clientMetadata, input.connectionMethod);
  return url.toString();
});
