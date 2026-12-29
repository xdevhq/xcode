import { expect, it } from "@effect/vitest";
import { EnvironmentId, HarnessInstanceId, ThreadId } from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { layer } from "./McpCatalogGatewayHttpServer.ts";
import { McpCatalogGateway } from "./McpCatalogGateway.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { McpSessionRegistry } from "./McpSessionRegistry.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";

it.effect("a catalog URL is not authority and builtin /mcp routing coexists", () =>
  Effect.gen(function* () {
    const scope: McpThreadInvocationScope = {
      environmentId: EnvironmentId.make("env"),
      requestNamespace: "issued",
      thread: {
        threadId: ThreadId.make("thread"),
        harnessSessionId: "issued",
        harnessInstanceId: HarnessInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(),
      issuedAt: 0,
    };
    const routes = Layer.merge(
      layer,
      HttpRouter.add("GET", "/mcp", Effect.succeed(HttpServerResponse.text("builtin"))),
    ).pipe(
      Layer.provideMerge(
        Layer.mock(McpSessionRegistry)({
          resolve: (token) => Effect.succeed(token === "valid" ? scope : undefined),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(McpCatalogGateway)({
          onFailuresChanged: () => () => undefined,
          onToolsListed: () => () => undefined,
          onSignInRefused: () => () => undefined,
          isListening: () => false,
          notices: () =>
            Stream.make({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }),
          handle: (identity, path) =>
            Effect.succeed(
              new Response(identity === path ? "catalog" : "denied", {
                status: identity === path ? 200 : 401,
              }),
            ),
        }),
      ),
      Layer.provideMerge(ServerSettingsService.layerTest()),
    );
    const web = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
      (value) => Effect.promise(() => value.dispose()),
    );
    const request = (path: string, authorization?: string, method = "POST") =>
      Effect.promise(() =>
        web.handler(
          new Request(
            `http://localhost${path}`,
            authorization ? { method, headers: { authorization } } : { method },
          ),
        ),
      );
    expect((yield* request("/mcp/catalog/issued")).status).toBe(401);
    expect((yield* request("/mcp/catalog/issued", "Bearer invalid")).status).toBe(401);
    expect((yield* request("/mcp/catalog/other", "Bearer valid")).status).toBe(401);
    const answered = yield* request("/mcp/catalog/issued", "Bearer valid");
    expect(answered.status).toBe(200);
    // Codex never opens the notice stream of a server without a session id.
    expect(answered.headers.get("mcp-session-id")).toBe("issued");
    expect((yield* request("/mcp/catalog/issued", "Bearer valid", "DELETE")).status).toBe(405);
    expect((yield* request("/mcp/catalog/other", "Bearer valid", "GET")).status).toBe(401);
    const notices = yield* request("/mcp/catalog/issued", "Bearer valid", "GET");
    expect(notices.headers.get("content-type")).toContain("text/event-stream");
    expect(yield* Effect.promise(() => notices.text())).toContain(
      'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
    );
    const builtin = yield* request("/mcp", undefined, "GET");
    expect(yield* Effect.promise(() => builtin.text())).toBe("builtin");
  }),
);

it.effect("unwraps the literal quotes Antigravity puts around argument names", () =>
  Effect.gen(function* () {
    const received: Array<unknown> = [];
    const scopeOf = (instance: string): McpThreadInvocationScope => ({
      environmentId: EnvironmentId.make("env"),
      requestNamespace: instance,
      thread: {
        threadId: ThreadId.make("thread"),
        harnessSessionId: "issued",
        harnessInstanceId: HarnessInstanceId.make(instance),
      },
      client: undefined,
      capabilities: new Set(),
      issuedAt: 0,
    });
    const routes = layer.pipe(
      Layer.provideMerge(
        Layer.mock(McpSessionRegistry)({ resolve: (token) => Effect.succeed(scopeOf(token)) }),
      ),
      Layer.provideMerge(
        Layer.mock(McpCatalogGateway)({
          onFailuresChanged: () => () => undefined,
          onToolsListed: () => () => undefined,
          onSignInRefused: () => () => undefined,
          isListening: () => false,
          notices: () => Stream.empty,
          handle: (_identity, _path, request) =>
            Effect.promise(async () => {
              received.push(
                ((await request.json()) as { params: { arguments: unknown } }).params.arguments,
              );
              return new Response("{}", { status: 200 });
            }),
        }),
      ),
      Layer.provideMerge(ServerSettingsService.layerTest()),
    );
    const web = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
      (value) => Effect.promise(() => value.dispose()),
    );
    // Declared properties arrive clean, free-form names do not. A name that really has quotes
    // arrives wrapped once more; names that would collide and string values stay as sent.
    const sent = {
      data: { '"mAP50@0.25"': 3.7, '"\\"q\\""': [{ a: 1, '"a"': '"v"' }] },
    };
    for (const token of ["antigravity", "codex"]) {
      yield* Effect.promise(() =>
        web.handler(
          new Request("http://localhost/mcp/catalog/issued", {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "metrics__record", arguments: sent },
            }),
          }),
        ),
      );
    }
    expect(received).toEqual([
      { data: { "mAP50@0.25": 3.7, '"q"': [{ a: 1, '"a"': '"v"' }] } },
      // Other agents' names are their own.
      sent,
    ]);
  }),
);
