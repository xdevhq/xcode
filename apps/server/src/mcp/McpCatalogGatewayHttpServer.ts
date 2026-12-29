import type { HarnessInstanceId } from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Registry from "./McpSessionRegistry.ts";
import { mayHoldQuotedKeys, unwrapQuotedArgumentKeys } from "./antigravityToolCall.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import { deriveHarnessInstanceConfigMap } from "../harness/HarnessInstanceRegistryHydration.ts";
import * as Settings from "../serverSettings.ts";
import * as Gateway from "./McpCatalogGateway.ts";

const encodeNotice = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** The request with its argument names as the agent meant them. */
const withPlainArgumentKeys = Effect.fn("McpCatalogGatewayHttpServer.withPlainArgumentKeys")(
  function* (request: Request, instanceId: HarnessInstanceId) {
    const body = yield* Effect.promise(() => request.text());
    let sent = body;
    if (mayHoldQuotedKeys(body)) {
      const settings = yield* (yield* Settings.ServerSettingsService).getSettings;
      if (deriveHarnessInstanceConfigMap(settings)[instanceId]?.driver === "antigravity")
        sent = unwrapQuotedArgumentKeys(body);
    }
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    return new Request(request.url, {
      method: request.method,
      headers,
      body: sent,
      signal: request.signal,
    });
  },
);

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const bearer = request.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const registry = yield* Registry.McpSessionRegistry;
  const scope = bearer ? yield* registry.resolve(bearer) : undefined;
  if (!scope)
    return HttpServerResponse.empty({ status: 401, headers: { "www-authenticate": "Bearer" } });
  if (request.method !== "POST" && request.method !== "GET")
    return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, POST" } });
  const webRequest = yield* HttpServerRequest.toWeb(request);
  const pathIdentity = new URL(webRequest.url).pathname.slice("/mcp/catalog/".length);
  const gateway = yield* Gateway.McpCatalogGateway;
  // Each POST gets its own transport; this one stream carries what the server says unasked.
  if (request.method === "GET")
    return scope.thread.harnessSessionId === pathIdentity
      ? eventStreamResponse(gateway.notices(pathIdentity), encodeNotice)
      : HttpServerResponse.empty({ status: 401, headers: { "www-authenticate": "Bearer" } });
  const response = HttpServerResponse.fromWeb(
    yield* gateway.handle(
      scope.thread.harnessSessionId,
      pathIdentity,
      yield* withPlainArgumentKeys(webRequest, scope.thread.harnessInstanceId),
    ),
  );
  // Codex listens for notices only on a server that names a session. The path already does.
  return response.status === 200
    ? HttpServerResponse.setHeader(response, "mcp-session-id", pathIdentity)
    : response;
});
export const layer = HttpRouter.add("*", "/mcp/catalog/:identity", handler);
