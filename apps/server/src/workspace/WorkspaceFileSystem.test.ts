import * as NodeModule from "node:module";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import { fileContentRevision } from "@xcode/shared/fileContentRevision";
import * as HostProcess from "@xcode/shared/HostProcess";
import { symlinksSupported } from "@xcode/shared/testing/symlinks";

const whitespaceFilePaths =
  HostProcess.Platform.defaultValue() === "win32"
    ? [" report.txt"]
    : [" report.txt", "report.txt ", "\treport.txt\t", " "];

const UNKNOWN_WORKSPACE_PREFIX = "xcode-unknown-workspace-";
const layerKnownWorkspacesTest = Layer.succeed(
  KnownWorkspaces.KnownWorkspaces,
  KnownWorkspaces.KnownWorkspaces.of({
    contains: (realPath) => Effect.succeed(!realPath.includes(UNKNOWN_WORKSPACE_PREFIX)),
    assertContains: (cwd) =>
      cwd.includes(UNKNOWN_WORKSPACE_PREFIX)
        ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
        : Effect.void,
  }),
);

const layerTest = WorkspaceFileSystem.layer.pipe(
  Layer.provide(layerKnownWorkspacesTest),
  Layer.provideMerge(WorkspaceEntries.layer),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "xcode-workspace-files-test-",
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "xcode-workspace-files-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents = "",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

it.layer(layerTest, { excludeTestServices: true })("WorkspaceFileSystemLive", (it) => {
  describe("getMetadata", () => {
    it.effect(
      "reports actual kinds for extensionless files, dotfiles, and dotted directories",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "custom-name", "hello");
          yield* writeTextFile(cwd, ".npmrc", "registry=test");
          yield* fs.makeDirectory(path.join(cwd, "folder.ts"));
          const file = path.join(cwd, "custom-name");
          const result = yield* service.getMetadata({
            paths: [
              file,
              path.join(cwd, ".npmrc"),
              path.join(cwd, "folder.ts"),
              file,
              path.join(cwd, "missing"),
              "relative-path",
            ],
          });
          expect(result.entries).toEqual([
            { kind: "file", byteLength: 5 },
            { kind: "file", byteLength: 13 },
            { kind: "directory" },
            { kind: "file", byteLength: 5 },
            null,
            null,
          ]);
        }),
    );

    it.effect("classifies extensionless shell scripts with CRLF shebangs", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const fixtures = {
          lf: "#!/bin/dash\nexit 0\n",
          crlf: "#!/bin/dash\r\nexit 0\r\n",
          other: "#!/usr/bin/run-dash\r\nexit 0\r\n",
        };
        for (const [name, contents] of Object.entries(fixtures)) {
          yield* writeTextFile(cwd, name, contents);
        }
        const result = yield* service.getMetadata({
          paths: Object.keys(fixtures).map((name) => path.join(cwd, name)),
        });
        expect(result.entries).toEqual([
          { kind: "file", byteLength: 19, mimeType: "text/x-shellscript" },
          { kind: "file", byteLength: 21, mimeType: "text/x-shellscript" },
          { kind: "file", byteLength: 29 },
        ]);
      }),
    );

    it.effect("classifies extensionless scripts with versioned Ruby shebangs", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const fixtures = {
          direct: "#!/usr/bin/ruby3.3\nputs 1\n",
          env: "#!/usr/bin/env ruby3.2\nputs 1\n",
          other: "#!/usr/bin/env rubyist\nputs 1\n",
        };
        for (const [name, contents] of Object.entries(fixtures)) {
          yield* writeTextFile(cwd, name, contents);
        }
        const result = yield* service.getMetadata({
          paths: Object.keys(fixtures).map((name) => path.join(cwd, name)),
        });
        expect(result.entries).toEqual([
          { kind: "file", byteLength: fixtures.direct.length, mimeType: "text/x-ruby" },
          { kind: "file", byteLength: fixtures.env.length, mimeType: "text/x-ruby" },
          { kind: "file", byteLength: fixtures.other.length },
        ]);
      }),
    );

    // A file chip for `file://attacker.test/s/a.ts` in an agent's message sent
    // the Windows user's NTLM credentials to attacker.test as it rendered.
    it.effect("never stats a network path", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statted: Array<string> = [];
        const service = yield* WorkspaceFileSystem.make.pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              stat: (requestedPath) => {
                statted.push(requestedPath);
                return fs.stat(requestedPath);
              },
            }),
          ),
          Effect.provide(layerKnownWorkspacesTest),
        );
        const paths = [
          "\\\\attacker.test\\s\\a.ts",
          "//attacker.test/s/a.ts",
          "/\\attacker.test\\s",
        ];
        expect((yield* service.getMetadata({ paths })).entries).toEqual([null, null, null]);
        expect(statted).toEqual([]);
      }),
    );
  });

  describe("readFile", () => {
    it.effect("reads UTF-8 files relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/index.ts", "export const answer = 42;\n");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "src/index.ts",
        });

        expect(result).toEqual({
          relativePath: "src/index.ts",
          contents: "export const answer = 42;\n",
          byteLength: 26,
          truncated: false,
        });

        const bomContents = "\uFEFFexport const answer = 42;\n";
        yield* writeTextFile(cwd, "bom.ts", bomContents);
        const bomRead = yield* workspaceFileSystem.readFile({ cwd, relativePath: "bom.ts" });
        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "bom.ts",
          contents: bomRead.contents.replace("42", "43"),
        });
        const fs = yield* FileSystem.FileSystem;
        const saved = yield* fs.readFile(`${cwd}/bom.ts`);
        expect([...saved]).toEqual([...new TextEncoder().encode(bomContents.replace("42", "43"))]);

        yield* writeTextFile(cwd, "report.txt", "ordinary file");
        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(cwd, relativePath, "whitespace file");
          const read = yield* workspaceFileSystem.readFile({ cwd, relativePath });
          expect(read.contents).toBe("whitespace file");
          expect(read.relativePath).toBe(relativePath);
        }
      }),
    );

    it.effect("reads host files outside the workspace root by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        yield* writeTextFile(outsideDir, "cleanup-report.md", "# Report\n");
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: absolutePath,
        });

        expect(result).toEqual({
          relativePath: absolutePath,
          contents: "# Report\n",
          byteLength: 9,
          truncated: false,
        });

        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(outsideDir, relativePath, "whitespace file");
          const requestedPath = path.join(outsideDir, relativePath);
          const read = yield* workspaceFileSystem.readFile({ cwd, relativePath: requestedPath });
          expect(read.contents).toBe("whitespace file");
          expect(read.relativePath).toBe(requestedPath);
        }
      }),
    );

    it.effect("reads ~/.claude/CLAUDE.md from the server home outside the workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const home = yield* makeTempDir;
        const relativePath = "~/.claude/CLAUDE.md";
        yield* writeTextFile(home, ".claude/CLAUDE.md", "# Notes\n");
        yield* writeTextFile(cwd, "~/.claude/CLAUDE.md", "Workspace decoy\n");

        const result = yield* workspaceFileSystem
          .readFile({ cwd, relativePath })
          .pipe(Effect.provideService(HostProcess.HomeDirectory, home));

        expect(result).toEqual({
          relativePath,
          contents: "# Notes\n",
          byteLength: 8,
          truncated: false,
        });
      }),
    );

    it.effect("does not read server state files", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(config.secretsDir, "example.bin", "example\n");
        yield* writeTextFile(config.stateDir, "statev2.sqlite", "example\n");

        for (const input of [
          { cwd, relativePath: path.join(config.secretsDir, "example.bin") },
          { cwd: config.stateDir, relativePath: "statev2.sqlite" },
        ]) {
          const error = yield* workspaceFileSystem.readFile(input).pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        }
        const metadata = yield* workspaceFileSystem.getMetadata({
          paths: [
            path.join(config.secretsDir, "example.bin"),
            path.join(config.stateDir, "statev2.sqlite"),
            config.stateDir,
          ],
        });
        expect(metadata.entries).toEqual([null, null, { kind: "directory" }]);
      }),
    );

    // Agents on Windows copy paths from Git Bash, which prints `C:\x` as `/c/x`.
    it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
      "reads a Git Bash drive path on Windows",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const filePath = path.join(yield* fs.realPath(yield* makeTempDir), "notes.md");
          yield* fs.writeFileString(filePath, "# Notes\n");
          const gitBashPath = `/${filePath[0]!.toLowerCase()}${filePath.slice(2).replaceAll("\\", "/")}`;

          expect((yield* service.getMetadata({ paths: [gitBashPath] })).entries).toEqual([
            { kind: "file", byteLength: 8 },
          ]);
          const result = yield* service.readFile({ cwd, relativePath: gitBashPath });
          expect(result).toMatchObject({ contents: "# Notes\n", truncated: false });
        }),
    );

    it.effect("refuses a network path outside the workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;

        const error = yield* workspaceFileSystem
          .readFile({ cwd: "//nas.test/share/project", relativePath: "//attacker.test/s/a.md" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    // This resolves inside the project, but Windows reads `\\?\` paths as
    // written, so realpath on the raw string signed in to attacker.test.
    it.effect("reads the network path it checked", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.make.pipe(
          Effect.provide(Layer.merge(layerKnownWorkspacesTest, NodePath.layerWin32)),
        );
        const targets: Array<string> = [];
        // Rejects without touching the filesystem, so a Windows runner never looks the share up.
        yield* workspaceFileSystem
          .readFile({
            cwd: "\\\\?\\UNC\\nas.test\\share\\project",
            relativePath: "\\\\?\\UNC\\attacker.test\\s\\..\\..\\nas.test\\share\\project\\a.md",
          })
          .pipe(
            Effect.provideService(WorkspaceFileSystem.Realpath, (target) => {
              targets.push(target);
              return Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
            }),
            Effect.exit,
          );

        expect(targets).toEqual(["\\\\?\\UNC\\nas.test\\share\\project\\a.md"]);
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "reads through symlinks that resolve outside the workspace root as read-only",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "specs/design.md", "outside\n");
          yield* writeTextFile(cwd, "inside.md", "inside\n");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "_files"));

          const result = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "_files/specs/design.md",
          });
          expect(result).toMatchObject({
            relativePath: "_files/specs/design.md",
            contents: "outside\n",
            readOnly: true,
          });

          const inside = yield* workspaceFileSystem.readFile({ cwd, relativePath: "inside.md" });
          expect(inside.readOnly).toBeUndefined();

          const missing = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "_files/missing/xcode.json",
            allowMissing: true,
          });
          expect(missing.exists).toBe(false);
        }),
    );

    it.effect("drops a multibyte character split by the read limit", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const limit = 1024 * 1024;
        const euro = new TextEncoder().encode("€");
        const bytes = new Uint8Array(limit - 1 + euro.length).fill(0x61);
        bytes.set(euro, limit - 1);
        yield* fileSystem.writeFile(path.join(cwd, "large.txt"), bytes);

        const result = yield* workspaceFileSystem.readFile({ cwd, relativePath: "large.txt" });

        expect(result.truncated).toBe(true);
        expect(result.byteLength).toBe(bytes.length);
        expect(result.contents).toBe("a".repeat(limit - 1));
      }),
    );

    it.effect.each([
      { name: "a NUL byte", bytes: [0x61, 0, 0x62] },
      { name: "invalid UTF-8", bytes: [0x63, 0x61, 0x66, 0xe9] },
    ])("rejects files with $name as text and copies them as base64", ({ bytes }) =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const absolutePath = path.join(cwd, "asset.bin");
        yield* fileSystem.writeFile(absolutePath, Uint8Array.from(bytes));

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "asset.bin" })
          .pipe(Effect.flip);
        const resolvedPath = yield* fileSystem.realPath(absolutePath);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceBinaryFileError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "asset.bin",
          resolvedPath,
        });
        expect("cause" in error).toBe(false);
        expect("contents" in error).toBe(false);

        const { contents } = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "asset.bin",
          encoding: "base64",
        });
        yield* writeTextFile(cwd, "copy.bin", "\uFEFFold");
        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "copy.bin",
          contents,
          encoding: "base64",
        });
        const copy = yield* fileSystem.readFile(path.join(cwd, "copy.bin"));
        expect(Array.from(copy)).toEqual(bytes);
      }),
    );
  });

  describe("writeFile", () => {
    it.effect("rejects writes outside a known workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: UNKNOWN_WORKSPACE_PREFIX,
        });

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: "plan.md", contents: "# nope\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(KnownWorkspaces.UnknownWorkspaceError);
        expect(yield* fileSystem.readDirectory(cwd)).toEqual([]);
      }),
    );

    it.effect("rejects writes by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: absolutePath, contents: "# Edited\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    it.effect("saves over an existing file without rescanning the workspace", () =>
      Effect.gen(function* () {
        const baseEntries = yield* WorkspaceEntries.WorkspaceEntries;
        let refreshCalls = 0;
        const workspaceFileSystem = yield* WorkspaceFileSystem.make.pipe(
          Effect.provide(layerKnownWorkspacesTest),
          Effect.provideService(
            WorkspaceEntries.WorkspaceEntries,
            WorkspaceEntries.WorkspaceEntries.of({
              ...baseEntries,
              refresh: (cwd, mode) => {
                refreshCalls += 1;
                return baseEntries.refresh(cwd, mode);
              },
            }),
          ),
        );
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/main.ts", "export {};\n");

        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "src/main.ts",
          contents: "export const edited = true;\n",
        });

        expect(yield* fileSystem.readFileString(path.join(cwd, "src/main.ts"))).toBe(
          "export const edited = true;\n",
        );

        yield* writeTextFile(cwd, "report.txt", "ordinary file");
        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(cwd, relativePath, "whitespace file");
          const written = yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath,
            contents: "edited",
          });
          expect(yield* fileSystem.readFileString(path.join(cwd, "report.txt"))).toBe(
            "ordinary file",
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, relativePath))).toBe("edited");
          expect(written.relativePath).toBe(relativePath);
        }
        expect(refreshCalls).toBe(0);
      }),
    );

    it.effect("replaces only the text that a save was made from", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const file = path.join(cwd, "notes.md");
        const save = (contents: string, madeFrom: string, relativePath = "notes.md") =>
          workspaceFileSystem.writeFile({
            cwd,
            relativePath,
            contents,
            ifRevisions: [fileContentRevision(madeFrom)],
          });

        yield* writeTextFile(cwd, "notes.md", "\uFEFFone\n");
        const read = yield* workspaceFileSystem.readFile({ cwd, relativePath: "notes.md" });
        yield* save("two\n", read.contents);
        expect(yield* fileSystem.readFileString(file)).toBe("two\n");

        yield* writeTextFile(cwd, "notes.md", "from an agent\n");
        const changed = yield* Effect.flip(save("three\n", "two\n"));
        expect(changed._tag).toBe("WorkspaceFileChangedError");
        expect(yield* fileSystem.readFileString(file)).toBe("from an agent\n");

        // Somebody else, or a save whose answer got lost, already wrote this text.
        yield* save("from an agent\n", "two\n");

        // Two clients save at once, both from the text on disk.
        const saves = yield* Effect.forEach(
          ["a\n", "b\n"],
          (contents) => Effect.exit(save(contents, "from an agent\n")),
          { concurrency: "unbounded" },
        );
        expect(saves.filter(Exit.isSuccess)).toHaveLength(1);
        expect(yield* fileSystem.readFileString(file)).toBe(
          Exit.isSuccess(saves[0]!) ? "a\n" : "b\n",
        );

        // The same through two hard links, which are one file under two paths.
        yield* writeTextFile(cwd, "notes.md", "shared\n");
        yield* fileSystem.link(file, path.join(cwd, "linked.md"));
        const linkedSaves = yield* Effect.all(
          [Effect.exit(save("a\n", "shared\n")), Effect.exit(save("b\n", "shared\n", "linked.md"))],
          { concurrency: "unbounded" },
        );
        expect(linkedSaves.filter(Exit.isSuccess)).toHaveLength(1);
        expect(yield* fileSystem.readFileString(file)).toBe(
          Exit.isSuccess(linkedSaves[0]) ? "a\n" : "b\n",
        );

        // The editor opens at most 1 MiB, but a file can grow over that while somebody types.
        const large = "x".repeat(1024 * 1024 + 1);
        yield* writeTextFile(cwd, "notes.md", large);
        yield* save(`${large}y`, large);
        expect(yield* fileSystem.readFileString(file)).toBe(`${large}y`);

        // A deleted file reads as empty, which is not the same as an empty file.
        yield* fileSystem.remove(file);
        const deleted = yield* Effect.flip(save("three\n", ""));
        expect(deleted._tag).toBe("WorkspaceFileChangedError");
        expect(yield* fileSystem.exists(file)).toBe(false);
      }),
    );

    // A file size limit makes the kernel stop a write partway, as a full disk does.
    it.effect.runIf(HostProcess.Platform.defaultValue() === "linux")(
      "keeps the old text when a save fails partway, and lets the next save through",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const before = "// old line\n".repeat(250);
          const after = "// new line\n".repeat(550);
          const file = path.join(cwd, "a.ts");
          // Unlike readFileString, this keeps the BOM.
          const readText = Effect.map(fileSystem.readFile(file), (bytes) =>
            Buffer.from(bytes).toString("utf8"),
          );
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const limitFileSize = (soft: string) =>
            spawner
              .exitCode(ChildProcess.make("prlimit", [`--pid=${process.pid}`, `--fsize=${soft}:`]))
              .pipe(Effect.orDie);

          // An autosave names the text it replaces; "Save" over a changed file names none.
          for (const ifRevisions of [[fileContentRevision(before)], undefined]) {
            yield* writeTextFile(cwd, "a.ts", `\uFEFF${before}`);
            const save = workspaceFileSystem.writeFile({
              cwd,
              relativePath: "a.ts",
              contents: after,
              ...(ifRevisions && { ifRevisions }),
            });
            const failed = yield* Effect.acquireUseRelease(
              limitFileSize("4096"),
              () => Effect.flip(save),
              () => limitFileSize("unlimited"),
            );
            expect(failed).toMatchObject({ operation: "write-file", cause: { code: "EFBIG" } });
            expect.soft(yield* readText).toBe(`\uFEFF${before}`);

            expect.soft(Exit.isSuccess(yield* Effect.exit(save))).toBe(true);
            expect.soft(yield* readText).toBe(`\uFEFF${after}`);
          }
        }),
    );

    it.effect("lets a client leave while the disk hangs, and keeps the next save waiting", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "notes.md", "one\n");
        yield* writeTextFile(cwd, "other.md", "one\n");
        const save = (relativePath: string, contents: string) =>
          workspaceFileSystem.writeFile({
            cwd,
            relativePath,
            contents,
            ifRevisions: [fileContentRevision("one\n")],
          });

        // The service writes through node:fs/promises, whose ESM exports follow this object.
        const fsPromises: {
          writeFile: (target: string, contents: string, ...rest: Array<never>) => Promise<void>;
        } = NodeModule.createRequire(import.meta.url)("node:fs/promises");
        const { writeFile } = fsPromises;
        const writes: string[] = [];
        const started = Promise.withResolvers<void>();
        const disk = Promise.withResolvers<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            fsPromises.writeFile = async (target, contents, ...rest) => {
              writes.push(contents);
              if (contents === "first\n") {
                started.resolve();
                await disk.promise;
              }
              await writeFile(target, contents, ...rest);
            };
            NodeModule.syncBuiltinESMExports();
          }),
          () =>
            Effect.sync(() => {
              disk.resolve();
              fsPromises.writeFile = writeFile;
              NodeModule.syncBuiltinESMExports();
            }),
        );

        const first = yield* Effect.forkChild(save("notes.md", "first\n"));
        yield* Effect.promise(() => started.promise);
        yield* Fiber.interrupt(first);
        const next = yield* Effect.forkChild(Effect.flip(save("notes.md", "next\n")));
        // Two whole saves of another file take longer than the way to the disk that `next` has.
        yield* save("other.md", "two\n");
        yield* save("other.md", "two\n");
        expect(writes).toEqual(["first\n", "two\n", "two\n"]);

        disk.resolve();
        expect((yield* Fiber.join(next))._tag).toBe("WorkspaceFileChangedError");
        expect(yield* fileSystem.readFileString(path.join(cwd, "notes.md"))).toBe("first\n");
      }),
    );

    it.effect("rejects writes outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;

        for (const relativePath of ["../escape.md", "../escape.md ", " folder/../../escape.md"]) {
          const error = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath, contents: "# nope\n" })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        }

        const escapedPath = path.resolve(cwd, "..", "escape.md");
        const escapedStat = yield* fileSystem
          .stat(escapedPath)
          .pipe(Effect.orElseSucceed(() => null));
        expect(escapedStat).toBeNull();
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects writes through symlinks that resolve outside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "existing.md", "outside\n");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "linked-dir"));
          yield* fileSystem.symlink(
            path.join(outsideDir, "existing.md"),
            path.join(cwd, "linked-file.md"),
          );
          yield* fileSystem.symlink(
            path.join(outsideDir, "missing.md"),
            path.join(cwd, "dangling.md"),
          );

          for (const relativePath of [
            "linked-dir/new.md",
            "linked-dir/nested/new.md",
            "linked-file.md",
          ]) {
            const error = yield* workspaceFileSystem
              .writeFile({ cwd, relativePath, contents: "# nope\n" })
              .pipe(Effect.flip);
            expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          }
          const danglingError = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: "dangling.md", contents: "# nope\n" })
            .pipe(Effect.flip);
          expect(danglingError).toBeInstanceOf(
            WorkspaceFileSystem.WorkspaceFileSystemOperationError,
          );
          expect(danglingError).toMatchObject({ operation: "realpath-target" });

          expect((yield* fileSystem.readDirectory(outsideDir)).toSorted()).toEqual(["existing.md"]);
          expect(yield* fileSystem.readFileString(path.join(outsideDir, "existing.md"))).toBe(
            "outside\n",
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "writes through symlinks that stay inside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parentDir = yield* makeTempDir;
          const cwd = path.join(parentDir, "workspace");
          const cwdAlias = path.join(parentDir, "workspace-alias");
          yield* writeTextFile(cwd, "docs/README.md", "old\n");
          yield* fileSystem.symlink(path.join(cwd, "docs"), path.join(cwd, "docs-alias"));
          yield* fileSystem.symlink("docs/README.md", path.join(cwd, "README.md"));
          yield* fileSystem.symlink(cwd, cwdAlias);

          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "docs-alias/plans/plan.md",
            contents: "# Plan\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "README.md",
            contents: "new\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd: cwdAlias,
            relativePath: "notes.md",
            contents: "notes\n",
          });
          // `..` after a link in cwd is resolved by name, as for the relative path.
          yield* fileSystem.symlink(path.join(cwd, "docs/plans"), path.join(cwd, "plans-alias"));
          yield* workspaceFileSystem.writeFile({
            cwd: `${path.join(cwd, "plans-alias")}${path.sep}..`,
            relativePath: "dotdot.md",
            contents: "dotdot\n",
          });

          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/plans/plan.md"))).toBe(
            "# Plan\n",
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/README.md"))).toBe("new\n");
          expect(yield* fileSystem.readLink(path.join(cwd, "README.md"))).toBe("docs/README.md");
          expect(yield* fileSystem.readFileString(path.join(cwd, "notes.md"))).toBe("notes\n");
          expect(yield* fileSystem.readFileString(path.join(cwd, "dotdot.md"))).toBe("dotdot\n");
        }),
    );

    it.effect("refuses writes into git's own folders", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, ".git/config", "[core]\n");
        yield* writeTextFile(cwd, ".bare/HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(cwd, ".bare/objects/info/packs");
        yield* writeTextFile(cwd, ".bare/refs/heads/main");
        yield* writeTextFile(cwd, ".bare/hooks/pre-push.sample");
        // Only a linked worktree's `.git` file ends the upward check, not any `.git` folder.
        yield* fileSystem.makeDirectory(path.join(cwd, ".bare/hooks/.git"));
        yield* writeTextFile(cwd, ".bare/worktrees/main/HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(cwd, ".bare/worktrees/main/commondir", "../..\n");
        if (symlinksSupported) yield* fileSystem.symlink(".git", path.join(cwd, "docs"));

        for (const [folder, relativePath] of [
          [cwd, ".git/config"],
          [cwd, ".git/hooks/pre-commit"],
          [cwd, "sub/.git"],
          [cwd, ".GIT/config"],
          [cwd, ".gıt/config"],
          [cwd, ".git. /config"],
          [cwd, ".git::$INDEX_ALLOCATION/config"],
          [cwd, "GIT~1/config"],
          [path.join(cwd, ".git"), "config"],
          [cwd, ".bare/config"],
          [path.join(cwd, ".bare"), "hooks/post-checkout"],
          [path.join(cwd, ".bare/hooks"), "post-checkout"],
          [path.join(cwd, ".bare/worktrees/main"), "commondir"],
          ...(symlinksSupported ? [[cwd, "docs/config"] as const] : []),
        ] as const) {
          const error = yield* workspaceFileSystem
            .writeFile({ cwd: folder, relativePath, contents: "[core]\n\tfsmonitor = x\n" })
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
        }

        expect(yield* fileSystem.readFileString(path.join(cwd, ".git/config"))).toBe("[core]\n");
        expect(yield* fileSystem.exists(path.join(cwd, ".bare/config"))).toBe(false);
        expect((yield* fileSystem.readDirectory(path.join(cwd, ".bare/hooks"))).toSorted()).toEqual(
          [".git", "pre-push.sample"],
        );
        expect(yield* fileSystem.exists(path.join(cwd, "sub"))).toBe(false);
        expect(
          yield* fileSystem.readFileString(path.join(cwd, ".bare/worktrees/main/commondir")),
        ).toBe("../..\n");
      }),
    );

    it.effect("writes files that sit beside git's folders", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parentDir = yield* makeTempDir;
        const bare = path.join(parentDir, "repo.git");
        yield* writeTextFile(bare, "HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(bare, "objects/info/packs");
        yield* writeTextFile(bare, "refs/heads/main");
        yield* writeTextFile(bare, "main/.git", `gitdir: ${path.join(bare, "worktrees/main")}\n`);

        for (const [cwd, relativePath] of [
          [path.join(bare, "main"), ".gitignore"],
          [path.join(bare, "main"), ".gitattributes"],
          [path.join(bare, "main"), ".github/workflows/ci.yml"],
          [path.join(bare, "main"), "vendor/lib.git/README.md"],
          [path.join(bare, "main/.github"), "CODEOWNERS"],
          [bare, "main/plan.md"],
        ] as const) {
          yield* workspaceFileSystem.writeFile({ cwd, relativePath, contents: "ok\n" });
          expect(yield* fileSystem.readFileString(path.join(cwd, relativePath))).toBe("ok\n");
        }
      }),
    );
  });

  describe("mutateEntry", () => {
    const failureOf = <A, R>(
      effect: Effect.Effect<A, WorkspaceFileSystem.WorkspaceEntryMutationError, R>,
    ) =>
      effect.pipe(
        Effect.flip,
        Effect.map((error) => error.failure),
      );

    it.effect("creates files and folders with their parents, and lists them", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* workspaceEntries.list({ cwd });

        const file = yield* service.mutateEntry({
          cwd,
          operation: { type: "create", relativePath: "src/new/index.ts", kind: "file" },
        });
        yield* service.mutateEntry({
          cwd,
          operation: { type: "create", relativePath: "docs/empty", kind: "directory" },
        });

        expect(file).toEqual({ relativePath: "src/new/index.ts" });
        expect(yield* fileSystem.readFileString(path.join(cwd, "src/new/index.ts"))).toBe("");
        expect((yield* fileSystem.stat(path.join(cwd, "docs/empty"))).type).toBe("Directory");
        expect((yield* workspaceEntries.list({ cwd })).entries).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: "src/new/index.ts" })]),
        );
      }),
    );

    it.effect("never overwrites, and reports missing sources", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "a.txt", "a");
        yield* writeTextFile(cwd, "b.txt", "b");
        yield* writeTextFile(cwd, "dir/c.txt", "c");

        for (const operation of [
          { type: "create", relativePath: "a.txt", kind: "file" },
          { type: "create", relativePath: "dir", kind: "directory" },
          { type: "move", fromPath: "a.txt", toPath: "b.txt" },
          { type: "copy", fromPath: "a.txt", toPath: "b.txt" },
          { type: "copy", fromPath: "a.txt", toPath: "dir" },
        ] as const) {
          expect(yield* failureOf(service.mutateEntry({ cwd, operation }))).toBe("already-exists");
        }
        for (const operation of [
          { type: "move", fromPath: "missing.txt", toPath: "x.txt" },
          { type: "copy", fromPath: "missing.txt", toPath: "x.txt" },
          { type: "trash", relativePath: "missing.txt" },
        ] as const) {
          expect(yield* failureOf(service.mutateEntry({ cwd, operation }))).toBe("not-found");
        }
        expect(yield* fileSystem.readFileString(path.join(cwd, "a.txt"))).toBe("a");
        expect(yield* fileSystem.readFileString(path.join(cwd, "b.txt"))).toBe("b");
        expect(yield* fileSystem.exists(path.join(cwd, "x.txt"))).toBe(false);
      }),
    );

    it.effect("moves and copies folders with everything in them", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/lib/a.ts", "a");
        yield* writeTextFile(cwd, "src/b.ts", "b");

        const copied = yield* service.mutateEntry({
          cwd,
          operation: { type: "copy", fromPath: "src", toPath: "backup/src" },
        });
        const moved = yield* service.mutateEntry({
          cwd,
          operation: { type: "move", fromPath: "src", toPath: "packages/core/src" },
        });
        const renamed = yield* service.mutateEntry({
          cwd,
          operation: {
            type: "move",
            fromPath: "packages/core/src/b.ts",
            toPath: "packages/core/src/c.ts",
          },
        });

        expect([copied, moved, renamed]).toEqual([
          { relativePath: "backup/src" },
          { relativePath: "packages/core/src" },
          { relativePath: "packages/core/src/c.ts" },
        ]);
        expect(yield* fileSystem.exists(path.join(cwd, "src"))).toBe(false);
        expect(yield* fileSystem.readFileString(path.join(cwd, "backup/src/lib/a.ts"))).toBe("a");
        expect(yield* fileSystem.readFileString(path.join(cwd, "backup/src/b.ts"))).toBe("b");
        expect(yield* fileSystem.readFileString(path.join(cwd, "packages/core/src/lib/a.ts"))).toBe(
          "a",
        );
        expect(yield* fileSystem.readFileString(path.join(cwd, "packages/core/src/c.ts"))).toBe(
          "b",
        );

        for (const operation of [
          { type: "move", fromPath: "backup", toPath: "backup/inner" },
          { type: "copy", fromPath: "backup", toPath: "backup/src/inner" },
        ] as const) {
          expect(yield* failureOf(service.mutateEntry({ cwd, operation }))).toBe("failed");
        }
        expect((yield* fileSystem.readDirectory(path.join(cwd, "backup"))).toSorted()).toEqual([
          "src",
        ]);
      }),
    );

    it.effect("refuses unknown workspaces and paths outside the workspace", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        const unknown = yield* fileSystem.makeTempDirectoryScoped({
          prefix: UNKNOWN_WORKSPACE_PREFIX,
        });
        yield* writeTextFile(cwd, "a.txt", "a");
        yield* writeTextFile(outsideDir, "outside.txt", "outside");
        const absolute = path.join(outsideDir, "outside.txt");

        expect(
          yield* failureOf(
            service.mutateEntry({
              cwd: unknown,
              operation: { type: "create", relativePath: "a.txt", kind: "file" },
            }),
          ),
        ).toBe("outside-workspace");
        for (const escape of [absolute, "../escape.txt", "folder/../../escape.txt"]) {
          for (const operation of [
            { type: "create", relativePath: escape, kind: "file" },
            { type: "move", fromPath: "a.txt", toPath: escape },
            { type: "copy", fromPath: "a.txt", toPath: escape },
            { type: "move", fromPath: escape, toPath: "b.txt" },
            { type: "copy", fromPath: escape, toPath: "b.txt" },
            { type: "trash", relativePath: escape },
          ] as const) {
            expect(yield* failureOf(service.mutateEntry({ cwd, operation }))).toBe(
              "outside-workspace",
            );
          }
        }
        expect(yield* fileSystem.readDirectory(unknown)).toEqual([]);
        expect(yield* fileSystem.readDirectory(outsideDir)).toEqual(["outside.txt"]);
        expect(yield* fileSystem.exists(path.resolve(cwd, "..", "escape.txt"))).toBe(false);
        expect(yield* fileSystem.readDirectory(cwd)).toEqual(["a.txt"]);
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "does not follow links out of the workspace, and copies links as links",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(cwd, "a.txt", "a");
          yield* writeTextFile(outsideDir, "secret.txt", "secret");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "linked-dir"));

          for (const operation of [
            { type: "create", relativePath: "linked-dir/new.txt", kind: "file" },
            { type: "move", fromPath: "a.txt", toPath: "linked-dir/a.txt" },
            { type: "copy", fromPath: "a.txt", toPath: "linked-dir/nested/a.txt" },
            { type: "copy", fromPath: "linked-dir/secret.txt", toPath: "stolen.txt" },
            { type: "trash", relativePath: "linked-dir/secret.txt" },
          ] as const) {
            expect(yield* failureOf(service.mutateEntry({ cwd, operation }))).toBe(
              "outside-workspace",
            );
          }

          // The link itself is a workspace entry: copying it copies the link, not the folder.
          yield* service.mutateEntry({
            cwd,
            operation: { type: "copy", fromPath: "linked-dir", toPath: "linked-copy" },
          });
          yield* service.mutateEntry({
            cwd,
            operation: { type: "move", fromPath: "linked-dir", toPath: "moved-link" },
          });
          expect(yield* fileSystem.readLink(path.join(cwd, "linked-copy"))).toBe(outsideDir);
          expect(yield* fileSystem.readLink(path.join(cwd, "moved-link"))).toBe(outsideDir);
          expect(yield* fileSystem.readDirectory(outsideDir)).toEqual(["secret.txt"]);
          expect(yield* fileSystem.exists(path.join(cwd, "stolen.txt"))).toBe(false);
        }),
    );

    it.effect("refuses the workspace root, git metadata, and server state", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, ".git/config", "[core]\n");
        yield* writeTextFile(cwd, "a.txt", "a");
        if (symlinksSupported) yield* fileSystem.symlink("..", path.join(cwd, "up"));

        for (const operation of [
          { type: "trash", relativePath: "." },
          { type: "move", fromPath: "sub/..", toPath: "elsewhere" },
          { type: "copy", fromPath: ".", toPath: "copy" },
          { type: "trash", relativePath: ".git" },
          { type: "trash", relativePath: ".git/config" },
          { type: "move", fromPath: ".git/config", toPath: "config" },
          { type: "copy", fromPath: "a.txt", toPath: ".git/hooks/pre-commit" },
          { type: "move", fromPath: "a.txt", toPath: "sub/.git" },
          { type: "create", relativePath: ".git/hooks/post-checkout", kind: "file" },
          ...(symlinksSupported
            ? [{ type: "trash", relativePath: `up/${path.basename(cwd)}` } as const]
            : []),
        ] as const) {
          expect(yield* failureOf(service.mutateEntry({ cwd, operation }))).toBe("protected-path");
        }
        // A workspace that holds the server's state folder cannot trash or move it.
        const stateParent = path.dirname(config.stateDir);
        expect(
          yield* failureOf(
            service.mutateEntry({
              cwd: stateParent,
              operation: { type: "trash", relativePath: path.basename(config.stateDir) },
            }),
          ),
        ).toBe("protected-path");

        expect(yield* fileSystem.readFileString(path.join(cwd, ".git/config"))).toBe("[core]\n");
        expect(yield* fileSystem.readFileString(path.join(cwd, "a.txt"))).toBe("a");
        expect(yield* fileSystem.exists(path.join(cwd, "sub"))).toBe(false);
      }),
    );

    it.effect("trashes an entry and restores it while it is in the trash", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "docs/guide/intro.md", "intro");

        const trashed = yield* service.mutateEntry({
          cwd,
          operation: { type: "trash", relativePath: "docs/guide" },
        });
        const trashId = trashed.trashId!;
        expect(trashed.relativePath).toBe("docs/guide");
        expect(yield* fileSystem.exists(path.join(cwd, "docs/guide"))).toBe(false);
        expect(
          (yield* fileSystem.readDirectory(path.join(config.trashDir, trashId))).toSorted(),
        ).toEqual(["manifest.json", "payload"]);

        const restored = yield* service.mutateEntry({
          cwd,
          operation: { type: "restore", trashId },
        });

        expect(restored).toEqual({ relativePath: "docs/guide" });
        expect(yield* fileSystem.readFileString(path.join(cwd, "docs/guide/intro.md"))).toBe(
          "intro",
        );
        expect(yield* fileSystem.exists(path.join(config.trashDir, trashId))).toBe(false);
        expect(
          yield* failureOf(service.mutateEntry({ cwd, operation: { type: "restore", trashId } })),
        ).toBe("trash-expired");
      }),
    );

    it.effect("keeps a trashed entry when its place is taken, and only restores real ids", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const otherCwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "notes.md", "old");
        const { trashId } = yield* service.mutateEntry({
          cwd,
          operation: { type: "trash", relativePath: "notes.md" },
        });
        yield* writeTextFile(cwd, "notes.md", "new");

        expect(
          yield* failureOf(
            service.mutateEntry({ cwd, operation: { type: "restore", trashId: trashId! } }),
          ),
        ).toBe("already-exists");
        for (const [folder, id] of [
          [cwd, "../../etc"],
          [cwd, "0b7f2bd2-3c1d-4b3e-9a51-0e8c2f6d1a99"],
          [otherCwd, trashId!],
        ] as const) {
          expect(
            yield* failureOf(
              service.mutateEntry({ cwd: folder, operation: { type: "restore", trashId: id } }),
            ),
          ).toBe("trash-expired");
        }
        expect(yield* fileSystem.readFileString(path.join(cwd, "notes.md"))).toBe("new");

        yield* fileSystem.remove(path.join(cwd, "notes.md"));
        yield* service.mutateEntry({ cwd, operation: { type: "restore", trashId: trashId! } });
        expect(yield* fileSystem.readFileString(path.join(cwd, "notes.md"))).toBe("old");
      }),
    );
  });
});
