import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";

/** How long a trashed entry stays restorable before the sweeper deletes it. */
const TRASH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export const TRASH_PAYLOAD_NAME = "payload";
export const TRASH_MANIFEST_NAME = "manifest.json";

export const TrashManifest = Schema.Struct({
  cwd: Schema.String,
  relativePath: Schema.String,
  trashedAt: Schema.Number,
  kind: Schema.Literals(["file", "directory", "symlink", "other"]),
});
export type TrashManifest = typeof TrashManifest.Type;

const TrashManifestJson = Schema.fromJsonString(TrashManifest);
export const encodeTrashManifest = Schema.encodeSync(TrashManifestJson);
const decodeTrashManifest = Schema.decodeUnknownEffect(TrashManifestJson);

// Trash ids name folders under the trash dir, so only the shape the server mints is accepted.
const TRASH_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isTrashId = (value: string) => TRASH_ID_PATTERN.test(value);

/** None when the manifest is missing or unreadable. */
export const readTrashManifest = Effect.fn("WorkspaceTrash.readManifest")(function* (
  entryDirectory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem
    .readFileString(path.join(entryDirectory, TRASH_MANIFEST_NAME))
    .pipe(Effect.flatMap(decodeTrashManifest), Effect.option);
});

/** Deletes trash entries older than the retention window. Returns how many it removed. */
export const sweepExpiredTrash = Effect.fn("WorkspaceTrash.sweepExpired")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const ids = yield* fileSystem
    .readDirectory(config.trashDir)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  let removed = 0;
  for (const id of ids) {
    const entryDirectory = path.join(config.trashDir, id);
    const manifest = yield* readTrashManifest(entryDirectory);
    // An entry without a readable manifest (an interrupted trash) ages by its folder's mtime.
    const trashedAt = Option.isSome(manifest)
      ? manifest.value.trashedAt
      : yield* fileSystem.stat(entryDirectory).pipe(
          Effect.map((stat) =>
            Option.getOrElse(
              Option.map(stat.mtime, (mtime) => mtime.getTime()),
              () => now,
            ),
          ),
          Effect.orElseSucceed(() => now),
        );
    if (now - trashedAt < TRASH_RETENTION_MS) continue;
    const deleted = yield* fileSystem.remove(entryDirectory, { recursive: true }).pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to delete expired trash entry", { id, cause }).pipe(
          Effect.as(false),
        ),
      ),
    );
    if (deleted) removed++;
  }
  return removed;
});

export const layerSweeper = Layer.effectDiscard(
  forkParked(
    sweepExpiredTrash().pipe(
      Effect.catchCause((cause) => Effect.logWarning("Trash sweep failed", { cause })),
      Effect.repeat(Schedule.spaced("1 hour")),
    ),
  ),
);
