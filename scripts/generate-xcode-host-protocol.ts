// Writes native/xcode-host/schema and the TypeScript-encoded fixtures; --check fails if stale.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { xcodeHostProtocolFiles } from "./lib/xcode-host-protocol.ts";

const program = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(import.meta.dirname, "../native/xcode-host");
  const check = process.argv.includes("--check");
  const stale: string[] = [];
  for (const [relative, contents] of Object.entries(xcodeHostProtocolFiles())) {
    const file = path.join(root, relative);
    const current = yield* fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    if (current === contents) continue;
    if (check) {
      stale.push(relative);
      continue;
    }
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    yield* fileSystem.writeFileString(file, contents);
  }
  if (stale.length > 0) {
    return yield* Effect.fail(
      `Stale xcode-host protocol files: ${stale.join(", ")}. Run vp run generate:xcode-host.`,
    );
  }
});

program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
