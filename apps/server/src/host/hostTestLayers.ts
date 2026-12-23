// oxlint-disable effecttsgo/node-builtin-import -- Runs outside an Effect runtime.
// Tests run a real external helper process next to the server under test.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as HostPtyAdapter from "../terminal/HostPtyAdapter.ts";
import type { HostAddress } from "./HostAddress.ts";
import * as HostBinary from "./HostBinary.ts";
import * as HostConnection from "./HostConnection.ts";

/** Server config for `baseDir`, connecting to `helperAddress` when given. */
export const hostConfigLayer = (baseDir: string, helperAddress?: HostAddress) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return ServerConfig.ServerConfig.of({ ...config, helperAddress });
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)));

/** The real PTY adapter and its host connection: a child helper, or an external one. */
export const hostPtyLayer = (baseDir: string, helperAddress?: HostAddress) =>
  HostPtyAdapter.layer.pipe(
    Layer.provideMerge(HostConnection.layer),
    Layer.provide(hostConfigLayer(baseDir, helperAddress)),
    // The helper's own files are test plumbing, outside any fixture filesystem under test.
    Layer.provide(NodeServices.layer),
  );

/** {@link hostPtyLayer} with a child helper and its own temporary base directory. */
export const hostPtyLayerTemp = Layer.unwrap(
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fileSystem) => fileSystem.makeTempDirectoryScoped({ prefix: "xcode-host-" })),
    Effect.map((baseDir) => hostPtyLayer(baseDir)),
  ),
);

/** The built helper, found the way the server finds it. */
export const hostBinary = (baseDir: string) =>
  HostBinary.make().pipe(
    Effect.flatMap((binary) => binary.resolve),
    Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
  );

/** Runs `xcode-host serve` until the scope closes; ready once it says it listens. */
export const serveHelper = (binary: string, url: string) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeChildProcess.ChildProcess>((resolve, reject) => {
          const helper = NodeChildProcess.spawn(binary, ["serve", "--listen", url], {
            stdio: ["ignore", "pipe", "inherit"],
          });
          helper.once("error", reject);
          helper.stdout.once("data", () => resolve(helper));
        }),
    ),
    (helper) => Effect.sync(() => helper.kill("SIGTERM")),
  );
