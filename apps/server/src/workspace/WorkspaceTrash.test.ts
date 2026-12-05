import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as WorkspaceTrash from "./WorkspaceTrash.ts";

const layerTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "xcode-workspace-trash-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

const addTrashEntry = Effect.fn("addTrashEntry")(function* (id: string) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entryDirectory = path.join(config.trashDir, id);
  yield* fileSystem.makeDirectory(path.join(entryDirectory, "payload"), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(entryDirectory, "manifest.json"),
    WorkspaceTrash.encodeTrashManifest({
      cwd: "/workspace",
      relativePath: "notes.md",
      trashedAt: yield* Clock.currentTimeMillis,
      kind: "directory",
    }),
  );
});

describe("WorkspaceTrash.sweepExpiredTrash", () => {
  it.effect("deletes entries past the retention window and keeps newer ones", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const day = 24 * 60 * 60 * 1000;
      expect(yield* WorkspaceTrash.sweepExpiredTrash()).toBe(0);

      yield* addTrashEntry("old");
      yield* TestClock.adjust(6 * day);
      yield* addTrashEntry("new");
      // No manifest: an interrupted trash ages by its folder's real mtime, which is recent.
      yield* fileSystem.makeDirectory(path.join(config.trashDir, "interrupted"));
      expect(yield* WorkspaceTrash.sweepExpiredTrash()).toBe(0);
      yield* TestClock.adjust(2 * day);

      expect(yield* WorkspaceTrash.sweepExpiredTrash()).toBe(1);
      expect((yield* fileSystem.readDirectory(config.trashDir)).toSorted()).toEqual([
        "interrupted",
        "new",
      ]);
    }).pipe(Effect.provide(layerTest)),
  );
});
