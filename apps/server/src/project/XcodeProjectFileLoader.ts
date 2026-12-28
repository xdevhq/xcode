import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { XCODEAPP_PROJECT_FILE_NAME, type XcodeProjectFile } from "@xcode/contracts";
import { XcodeProjectFileFromJson } from "@xcode/shared/xcodeProjectFile";
import { projectFileProbe } from "../workspace/WorkspacePaths.ts";

const decodeXcodeProjectFileJson = Schema.decodeEffect(XcodeProjectFileFromJson);

export class XcodeProjectFileLoadError extends Schema.TaggedError<XcodeProjectFileLoadError>()(
  "XcodeProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} ${XCODEAPP_PROJECT_FILE_NAME} at ${this.filePath}.`;
  }
}

export class XcodeProjectFileLoader extends Context.Service<
  XcodeProjectFileLoader,
  {
    /**
     * Missing/unreadable/invalid files return none, with warnings for invalid files. Fails only when
     * the read timed out, because then the file may exist and callers must not cache its absence.
     */
    readonly load: (
      workspaceRoot: string,
    ) => Effect.Effect<Option.Option<XcodeProjectFile>, XcodeProjectFileLoadError>;
  }
>()("xcode/project/XcodeProjectFileLoader") {}

const logXcodeProjectFileLoadError = (error: XcodeProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: XcodeProjectFileLoader["Service"]["load"] = Effect.fn("XcodeProjectFileLoader.load")(
    function* (workspaceRoot) {
      const filePath = path.join(workspaceRoot, XCODEAPP_PROJECT_FILE_NAME);
      const raw = yield* projectFileProbe(fileSystem.readFileString(filePath)).pipe(
        Effect.asSome,
        Effect.catchTags({
          PlatformError: (error) => {
            if (error.reason._tag === "NotFound") return Effect.succeed(Option.none<string>());
            const failure = new XcodeProjectFileLoadError({
              operation: "read",
              workspaceRoot,
              filePath,
              cause: error,
            });
            return error.reason._tag === "TimedOut"
              ? Effect.fail(failure)
              : logXcodeProjectFileLoadError(failure).pipe(Effect.as(Option.none<string>()));
          },
        }),
      );
      if (Option.isNone(raw)) {
        return Option.none<XcodeProjectFile>();
      }
      return yield* decodeXcodeProjectFileJson(raw.value).pipe(
        Effect.asSome,
        Effect.catchTags({
          SchemaError: (error) =>
            logXcodeProjectFileLoadError(
              new XcodeProjectFileLoadError({
                operation: "decode",
                workspaceRoot,
                filePath,
                cause: error,
              }),
            ).pipe(Effect.as(Option.none<XcodeProjectFile>())),
        }),
      );
    },
  );

  return XcodeProjectFileLoader.of({ load });
});

export const layer = Layer.effect(XcodeProjectFileLoader, make);
