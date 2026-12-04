import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@xcode/contracts";
import {
  noCompatibilityPolicy,
  type HarnessCompatibilityLookup,
} from "@xcode/harness-core/server/compatibility";
import * as HarnessHost from "@xcode/harness-core/server/HarnessHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

export interface TestHarnessHostOptions {
  readonly cwd?: string;
  readonly settings?: ServerSettings;
  readonly runBackgroundWork?: boolean;
  readonly compatibility?: HarnessCompatibilityLookup;
}

export class TestHarnessHostSettings extends Context.Service<
  TestHarnessHostSettings,
  { readonly set: (settings: ServerSettings) => Effect.Effect<void> }
>()("@xcode/harness-testing/TestHarnessHost/TestHarnessHostSettings") {}

export const layer = (
  options: TestHarnessHostOptions = {},
): Layer.Layer<
  HarnessHost.HarnessHost | TestHarnessHostSettings,
  never,
  FileSystem.FileSystem | Path.Path
> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "xcode-harness-host-" })
        .pipe(Effect.orDie);
      const stateDir = path.join(baseDir, "userdata");
      const harnessStatusCacheDir = path.join(baseDir, "caches");
      const attachmentsDir = path.join(stateDir, "attachments");
      for (const directory of [stateDir, harnessStatusCacheDir, attachmentsDir]) {
        yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie);
      }
      const settings = yield* Ref.make(options.settings ?? DEFAULT_SERVER_SETTINGS);
      const credentials = new Map<string, Uint8Array>();
      const host = HarnessHost.HarnessHost.of({
        compatibility: options.compatibility ?? noCompatibilityPolicy,
        paths: {
          cwd: options.cwd ?? process.cwd(),
          baseDir,
          stateDir,
          harnessStatusCacheDir,
          attachmentsDir,
        },
        settings: {
          get: Ref.get(settings),
          withSnapshot: (use) => Ref.get(settings).pipe(Effect.flatMap(use)),
          changes: Stream.empty,
          subscribe: Effect.succeed(Stream.empty),
        },
        shouldRunBackgroundWork: Effect.fn("HarnessHost.shouldRunBackgroundWork")(function () {
          return Effect.succeed(options.runBackgroundWork ?? true);
        }),
        resolveAttachmentPath: (attachment) => path.join(attachmentsDir, attachment.id),
        credentials: Effect.fn("HarnessHost.credentials")(function (namespace, bindingId) {
          return Effect.sync(() => {
            const key = `${namespace}:${bindingId}`;
            return {
              binding: { owner: "xcode" as const, key },
              get: Effect.sync(() => Option.fromUndefinedOr(credentials.get(key))),
              set: (value: Uint8Array) => Effect.sync(() => void credentials.set(key, value)),
              remove: Effect.sync(() => void credentials.delete(key)),
            };
          });
        }),
      });
      return Context.make(HarnessHost.HarnessHost, host).pipe(
        Context.add(TestHarnessHostSettings, {
          set: (next) => Ref.set(settings, next),
        }),
      );
    }),
  );
