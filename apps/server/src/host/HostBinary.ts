import * as HostProcess from "@xcode/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

export class HostBinaryUnsupported extends Schema.TaggedError<HostBinaryUnsupported>()(
  "HostBinaryUnsupported",
  {
    platform: Schema.String,
    architecture: Schema.String,
  },
) {
  override get message(): string {
    return `The terminal host is unsupported on ${this.platform}/${this.architecture}.`;
  }
}

export class HostBinaryNotFound extends Schema.TaggedError<HostBinaryNotFound>()(
  "HostBinaryNotFound",
  {
    platform: Schema.String,
    architecture: Schema.String,
    candidates: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `The terminal host binary (xcode-host) was not found for ${this.platform}/${this.architecture}; build it with "vp run build:xcode-host".`;
  }
}

export class HostBinaryNotExecutable extends Schema.TaggedError<HostBinaryNotExecutable>()(
  "HostBinaryNotExecutable",
  {
    path: Schema.String,
    mode: Schema.Number,
  },
) {
  override get message(): string {
    return `The terminal host binary at '${this.path}' is not executable.`;
  }
}

export type HostBinaryError = HostBinaryUnsupported | HostBinaryNotFound | HostBinaryNotExecutable;

export class HostBinary extends Context.Service<
  HostBinary,
  {
    readonly resolve: Effect.Effect<string, HostBinaryError>;
  }
>()("xcode/host/HostBinary") {}

function binaryName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "xcode-host.exe" : "xcode-host";
}

function hostRustTarget(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  linuxLibc?: typeof HostProcess.LinuxLibc.Service,
): string | undefined {
  if (platform === "darwin") {
    return architecture === "arm64"
      ? "aarch64-apple-darwin"
      : architecture === "x64"
        ? "x86_64-apple-darwin"
        : undefined;
  }
  if (platform === "linux") {
    if (linuxLibc !== "gnu") {
      return undefined;
    }
    return architecture === "arm64"
      ? "aarch64-unknown-linux-gnu"
      : architecture === "x64"
        ? "x86_64-unknown-linux-gnu"
        : undefined;
  }
  if (platform === "win32") {
    return architecture === "arm64"
      ? "aarch64-pc-windows-msvc"
      : architecture === "x64"
        ? "x86_64-pc-windows-msvc"
        : undefined;
  }
  return undefined;
}

export const make = Effect.fn("host.hostBinary.make")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const linuxLibc = platform === "linux" ? yield* HostProcess.LinuxLibc : undefined;
  const executableName = binaryName(platform);
  const rustTarget = hostRustTarget(platform, architecture, linuxLibc);
  const overrideCandidates = [environment.XCODEAPP_HOST_PATH, config.hostPath].filter(
    (candidate): candidate is string => Boolean(candidate),
  );
  const cargoOutputDirectories =
    rustTarget === undefined
      ? []
      : [
          path.join("target", rustTarget, "release"),
          path.join("target", "release"),
          path.join("target", "debug"),
        ];
  const sourceCandidates = [
    path.resolve(import.meta.dirname, "../../../../native/xcode-host"),
    path.resolve(import.meta.dirname, "../../../native/xcode-host"),
  ].flatMap((crateDirectory) =>
    cargoOutputDirectories.map((directory) => path.join(crateDirectory, directory, executableName)),
  );
  const bundledCandidates =
    rustTarget === undefined
      ? []
      : [
          path.resolve(import.meta.dirname, "xcode-host", executableName),
          path.resolve(import.meta.dirname, "../xcode-host", executableName),
          ...sourceCandidates,
        ];
  if (overrideCandidates.length === 0 && bundledCandidates.length === 0) {
    return HostBinary.of({
      resolve: Effect.fail(
        new HostBinaryUnsupported({
          platform,
          architecture,
        }),
      ),
    });
  }

  const candidates = [...overrideCandidates, ...bundledCandidates];

  const resolve: HostBinary["Service"]["resolve"] = Effect.gen(function* () {
    for (const candidate of candidates) {
      const exists = yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
      if (!exists) continue;

      const stat = yield* fileSystem.stat(candidate).pipe(Effect.option);
      if (Option.isSome(stat)) {
        // Windows skips exec-bit checks, so directories would otherwise pass until spawn.
        const unusable =
          stat.value.type === "Directory" ||
          (platform !== "win32" && (stat.value.mode & 0o111) === 0);
        if (unusable) {
          return yield* new HostBinaryNotExecutable({
            path: candidate,
            mode: stat.value.mode,
          });
        }
      }

      return candidate;
    }

    return yield* new HostBinaryNotFound({
      platform,
      architecture,
      candidates,
    });
  });

  return HostBinary.of({ resolve });
});

export const layer = Layer.effect(HostBinary, make());
