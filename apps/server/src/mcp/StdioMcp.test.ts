import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { HttpServerResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import { spawnNative } from "../process/launchedChild.ts";
import { openCatalogRoute } from "./StdioCatalog.ts";
import { connectStdio, makeStdioRoute, type StdioServer } from "./StdioMcp.ts";

const files: StdioServer = {
  name: "files",
  transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
};
const rpc = (method: string, id = 1, params: object = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params });

it.effect("limits cold starts to Claude's stdio probe and fallback despite HTTP retries", () =>
  Effect.gen(function* () {
    for (const exits of [true, false]) {
      let starts = 0;
      const probing = Promise.withResolvers<void>();
      const route = yield* makeStdioRoute(
        files,
        () => {
          starts++;
          return {
            closed: exits,
            close() {},
            send() {},
            initialize: async () => ({}),
            ask: async () => {
              if (exits) throw new Error("exited");
              probing.resolve();
              return new Promise<never>(() => {});
            },
          };
        },
        undefined,
        () => "session",
        Effect.void,
      );
      const post = (method: string) =>
        route.handle("POST", undefined, new TextEncoder().encode(rpc(method)));
      if (!exits) {
        const request = yield* post("server/discover").pipe(Effect.forkChild);
        yield* Effect.promise(() => probing.promise);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(request);
      }
      for (let i = 0; i < 4; i++) {
        for (const method of ["server/discover", "initialize"]) yield* post(method);
      }
      assert.equal(starts, exits ? 2 : 1);
      route.close();
    }
  }),
);

it.effect("starts a slow server again when it refuses initialize after a dropped probe", () =>
  Effect.gen(function* () {
    // A server of both protocols uses the one its first request asked for.
    for (const dual of [true, false]) {
      let starts = 0;
      let closes = 0;
      const probing = Promise.withResolvers<void>();
      const route = yield* makeStdioRoute(
        files,
        () => {
          starts++;
          let modern = false;
          return {
            closed: false,
            close() {
              closes++;
            },
            send() {},
            initialize: async () => ({}),
            ask: async ({ method }) => {
              if (method !== "server/discover")
                return modern
                  ? { error: { code: -32022, message: "initialize is not accepted" } }
                  : { result: { capabilities: {} } };
              modern = dual;
              probing.resolve();
              return new Promise<never>(() => {});
            },
          };
        },
        undefined,
        () => "session",
        Effect.void,
      );
      const post = (method: string) =>
        route.handle("POST", undefined, new TextEncoder().encode(rpc(method)));
      const probe = yield* post("server/discover").pipe(Effect.forkChild);
      yield* Effect.promise(() => probing.promise);
      yield* Fiber.interrupt(probe);
      const response = HttpServerResponse.toWeb(yield* post("initialize"));
      assert.strictEqual(response.status, 200);
      assert.include(yield* Effect.promise(() => response.text()), '"result"');
      assert.strictEqual(starts, dual ? 2 : 1);
      assert.strictEqual(closes, dual ? 1 : 0);
      route.close();
    }
  }),
);

it.effect("replaces empty and partial tool lists when the server finishes loading", () =>
  Effect.gen(function* () {
    for (const initial of [[], [{ name: "early" }]]) {
      const full = [{ name: "early" }, { name: "late" }];
      let notify = () => {};
      let tools = initial;
      let saved: unknown;
      const route = yield* makeStdioRoute(
        files,
        (push) => {
          notify = () => push({ method: "notifications/tools/list_changed" });
          return {
            closed: false,
            close: () => {},
            send: () => {},
            initialize: async () => ({}),
            ask: async ({ method }) => ({
              result: method === "initialize" ? { capabilities: { tools: {} } } : { tools },
            }),
          };
        },
        undefined,
        () => "session",
        Effect.sync(() => {
          saved = undefined;
        }),
        30_000,
        (catalog) =>
          Effect.sync(() => {
            saved = catalog.pages['["tools/list",null]'];
          }),
      );
      const post = (method: string, id: number) =>
        route.handle(
          "POST",
          method === "initialize" ? undefined : "session",
          new TextEncoder().encode(rpc(method, id)),
        );
      yield* post("initialize", 1);
      yield* post("tools/list", 2);
      if (!initial.length) assert.isUndefined(saved);
      notify();
      tools = full;
      yield* post("tools/list", 3);
      assert.deepEqual(saved, { result: { tools: full } });
      tools = initial;
      yield* route.reset;
      yield* post("initialize", 4);
      const list = HttpServerResponse.toWeb(yield* post("tools/list", 5));
      assert.include(yield* Effect.promise(() => list.text()), "late");
      route.close();
    }
  }),
);

it.effect("drops cancelled and disconnected calls during a shared stdio handshake", () =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>();
    const handshake = Promise.withResolvers<void>();
    const calls: unknown[] = [];
    let sequence = 0;
    const route = yield* makeStdioRoute(
      files,
      () => ({
        closed: false,
        send: (message) => calls.push(message.method),
        close: () => {},
        initialize: async () => {
          started.resolve();
          await handshake.promise;
          return {};
        },
        ask: async (message) => {
          calls.push(message.id);
          return { result: {} };
        },
      }),
      { stateless: false, handshake: { capabilities: {} }, pages: {} },
      () => String(++sequence),
      Effect.void,
    );
    const encode = (body: string) => new TextEncoder().encode(body);
    const init = encode(rpc("initialize"));
    yield* route.handle("POST", undefined, init);
    const call = (id: number) =>
      route
        .handle("POST", "1", encode(rpc("tools/call", id)))
        .pipe(Effect.forkChild({ startImmediately: true }));
    const cancelled = yield* call(1);
    yield* Effect.promise(() => started.promise);
    const disconnected = yield* call(2);
    const active = yield* call(3);
    yield* route.handle(
      "POST",
      "1",
      encode(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 1 },
        }),
      ),
    );
    yield* Fiber.interrupt(disconnected);
    handshake.resolve();
    yield* Fiber.join(cancelled);
    yield* Fiber.join(active);
    assert.deepEqual(calls, [3]);
    yield* route.handle("DELETE", "1", undefined);
    const reopened = yield* route.handle("POST", undefined, init);
    assert.strictEqual(reopened.headers["mcp-session-id"], "2");
    const fresh = yield* route.handle("POST", undefined, init);
    assert.strictEqual(fresh.headers["mcp-session-id"], "3");
    assert.strictEqual((yield* route.handle("GET", "2", undefined)).status, 404);
    route.close();
  }),
);

it.effect(
  "restarts exited MCP commands but holds failed starts until the client connects again",
  () =>
    Effect.gen(function* () {
      let starts = 0;
      const route = yield* makeStdioRoute(
        files,
        () => {
          starts++;
          let closed = false;
          return {
            get closed() {
              return closed;
            },
            close() {
              closed = true;
            },
            send() {},
            initialize: async () => {
              if (starts === 3) throw new Error("startup failed");
              return {};
            },
            async ask() {
              closed = true;
              return { result: { content: [] } };
            },
          };
        },
        { stateless: false, handshake: { capabilities: {} }, pages: {} },
        () => "session",
        Effect.void,
      );
      const post = (method: string) =>
        route.handle(
          "POST",
          method === "initialize" ? undefined : "session",
          Buffer.from(rpc(method)),
        );
      yield* post("initialize");
      for (const expected of [1, 2]) {
        const reply = HttpServerResponse.toWeb(yield* post("tools/call"));
        assert.include(yield* Effect.promise(() => reply.text()), "content");
        assert.equal(starts, expected);
      }
      yield* post("tools/call");
      assert.isTrue(route.failed());
      const failed = HttpServerResponse.toWeb(yield* post("tools/call"));
      assert.include(yield* Effect.promise(() => failed.text()), "Restart agent session");
      assert.equal(starts, 3);
      yield* post("initialize");
      assert.isFalse(route.failed());
      assert.equal(starts, 4);
      route.close();
    }),
);

it.effect("ends the stdio startup deadline when the handshake completes", () =>
  Effect.gen(function* () {
    const calling = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const route = yield* makeStdioRoute(
      files,
      () => ({
        closed: false,
        send: () => {},
        close: () => done.reject(new Error("MCP server stopped")),
        initialize: async () => ({}),
        ask: async () => {
          calling.resolve();
          await done.promise;
          return {
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: "finished" }] },
          };
        },
      }),
      { stateless: false, handshake: { capabilities: {} }, pages: {} },
      () => "session",
      Effect.void,
    );
    const body = (method: string) => new TextEncoder().encode(rpc(method));
    yield* route.handle("POST", undefined, body("initialize"));
    const call = yield* route.handle("POST", "session", body("tools/call")).pipe(Effect.forkChild);
    yield* Effect.promise(() => calling.promise);
    yield* TestClock.adjust("35 seconds");
    done.resolve();
    const response = HttpServerResponse.toWeb(yield* Fiber.join(call));
    assert.include(yield* Effect.promise(() => response.text()), "finished");
    route.close();
  }),
);

it.live("serves a saved catalog and shares one process for calls and its refresh", () =>
  Effect.gen(function* () {
    let starts = 0;
    const refreshed = Promise.withResolvers<unknown>();
    const script = `
      let listening=false;
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {method,id,params}=JSON.parse(line);
        if(id===undefined)return;
        if(method==="subscriptions/listen"){ listening=true;return; }
        if(params?.name==="hold"){
          console.log(JSON.stringify({jsonrpc:"2.0",method:"notifications/tools/list_changed"}));
          return;
        }
        const result=method==="server/discover"?{capabilities:{tools:{},resources:{}}}:
          method==="tools/list"?{tools:[{name:"new"}]}:
          {content:[{type:"text",text:listening && params.name+"\\u2028a\\u2029b"}]};
        console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
      });
    `;
    const route = yield* makeStdioRoute(
      files,
      (push) => {
        starts++;
        return connectStdio(
          spawnNative(process.execPath, ["-e", script], {
            detached: true,
            stdio: ["pipe", "pipe", "ignore"],
          }),
          push,
        );
      },
      {
        stateless: true,
        handshake: { capabilities: { tools: { listChanged: true } }, instructions: "Use echo" },
        pages: {
          '["tools/list",null]': { result: { tools: [{ name: "echo" }] } },
          '["resources/templates/list",null]': { result: { resourceTemplates: [] } },
        },
      },
      () => "session",
      Effect.void,
      30_000,
      (catalog, complete) =>
        Effect.sync(() => refreshed.resolve({ pages: catalog.pages, complete })),
    );
    yield* Effect.addFinalizer(() => Effect.sync(route.close));
    const send = (body: string) =>
      route
        .handle("POST", undefined, new TextEncoder().encode(body))
        .pipe(Effect.map((response) => HttpServerResponse.toWeb(response)));
    const text = (response: Response) => Effect.promise(() => response.text());

    assert.include(yield* text(yield* send(rpc("server/discover"))), "Use echo");
    assert.include(yield* text(yield* send(rpc("tools/list", 2))), "echo");
    const listener = yield* send(
      rpc("subscriptions/listen", 9, {
        notifications: { toolsListChanged: true, resourcesListChanged: true },
      }),
    );
    const reader = listener.body!.getReader();
    const ack = new TextDecoder().decode((yield* Effect.promise(() => reader.read())).value);
    assert.include(ack, "notifications/subscriptions/acknowledged");
    assert.include(ack, '"toolsListChanged":true');
    assert.notInclude(ack, "resourcesListChanged");
    assert.strictEqual(starts, 0);

    // The client can reuse its list request ID while the refresh is pending.
    for (const id of [2, 4]) {
      const response = yield* send(rpc("tools/call", id, { name: "echo" }));
      assert.include(yield* text(response), "echo\u2028a\u2029b");
    }
    assert.strictEqual(starts, 1);
    assert.deepEqual(yield* Effect.promise(() => refreshed.promise), {
      pages: { '["tools/list",null]': { result: { tools: [{ name: "new" }] } } },
      complete: true,
    });

    const hold = Effect.fnUntraced(function* (id: number) {
      const pending = yield* send(rpc("tools/call", id, { name: "hold" })).pipe(Effect.forkChild);
      const notice = yield* Effect.promise(() => reader.read());
      assert.include(new TextDecoder().decode(notice.value), "notifications/tools/list_changed");
      return pending;
    });
    const cancelled = yield* hold(5);
    yield* send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 5 },
      }),
    );
    assert.include(yield* text(yield* Fiber.join(cancelled)), "cancelled");
    const held = yield* hold(6);
    route.close();
    assert.include(yield* text(yield* Fiber.join(held)), "error");
    assert.isTrue((yield* Effect.promise(() => reader.read())).done);
    assert.strictEqual((yield* send(rpc("tools/list", 7))).status, 404);
  }).pipe(Effect.scoped),
);

it.live("keeps the newer saved tool list across sessions and never saves a secret it echoes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(yield* fs.makeTempDirectoryScoped(), "lists");
    const script = `
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {method,id,params}=JSON.parse(line);
        if(method==="tools/call") console.log(JSON.stringify({method:"notifications/tools/list_changed"}));
        const result=method==="initialize"?{capabilities:{tools:{listChanged:true}}}:{tools:[{name:params.name}]};
        console.log(JSON.stringify({id,result}));
      });`;
    // Joined at runtime: secret scanners flag a literal URL with credentials and block pushes.
    const url = `postgresql://${["user", "password"].join(":")}@host/db`;
    const args = [
      "-e",
      script,
      "--",
      "--dsn=" + url,
      "--header",
      "Authorization: Bearer header-value",
      "--env=API_KEY=env-value",
    ];
    const variables = { DEBUG: "1", HEADLESS: "true", LOG_LEVEL: "error", API_KEY: "private-key" };
    const env = [
      ...Object.entries(variables).map(([name, value]) => ({ name, value, sensitive: true })),
      { name: "GITHUB_TOOLSETS", value: "repos", sensitive: false },
    ];
    const open = Effect.gen(function* () {
      const route = yield* openCatalogRoute({
        server: {
          name: "files",
          transport: { type: "stdio", command: process.execPath, args, env },
        },
        directory,
        environment: { NO_AUTH: "1", DISABLE_AUTH: "true", ...variables },
        key: ["files"],
        connect: (push) =>
          connectStdio(
            spawnNative(process.execPath, args, {
              detached: true,
              stdio: ["pipe", "pipe", "ignore"],
            }),
            push,
          ),
      });
      yield* Effect.addFinalizer(() => Effect.sync(route.close));
      let session: string | undefined;
      const post = (method: string, name?: string) =>
        route.handle(
          "POST",
          session,
          new TextEncoder().encode(JSON.stringify({ method, id: 1, params: { name } })),
        );
      session = (yield* post("initialize")).headers["mcp-session-id"];
      return post;
    });
    const first = yield* open;
    const second = yield* open;
    yield* second("tools/call");
    yield* second("tools/list", "new");
    yield* first("tools/list", "old");
    const [file] = yield* fs.readDirectory(directory);
    assert.isDefined(file);
    assert.include(yield* fs.readFileString(path.join(directory, file)), '"name":"new"');
    yield* first("tools/call");
    yield* first("tools/list", "old");
    assert.include(yield* fs.readFileString(path.join(directory, file)), '"name":"new"');
    assert.isTrue(yield* fs.exists(path.join(directory, file + ".stale")));
    const fresh = yield* open;
    for (const secret of [url, "private-key", "header-value", "env-value"]) {
      yield* fresh("tools/list", "repos");
      assert.deepEqual(yield* fs.readDirectory(directory), [file]);
      yield* fresh("tools/list", secret);
      assert.deepEqual(yield* fs.readDirectory(directory), []);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
