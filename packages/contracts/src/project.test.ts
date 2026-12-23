import { assert, describe, expect, it, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";

import {
  ProjectFaviconPath,
  ProjectMutateEntryError,
  ProjectMutateEntryInput,
  ReceivedProjectIcon,
} from "./project.ts";

describe("project entry mutations", () => {
  const decodeInput = Schema.decodeUnknownSync(ProjectMutateEntryInput);

  it("decodes each operation and rejects empty paths and unknown operations", () => {
    const cwd = "/workspace";
    for (const operation of [
      { type: "create", relativePath: " notes.md", kind: "file" },
      { type: "move", fromPath: "a", toPath: "b/a" },
      { type: "copy", fromPath: "a", toPath: "a copy" },
      { type: "trash", relativePath: "a" },
      { type: "restore", trashId: "0b7f2bd2-3c1d-4b3e-9a51-0e8c2f6d1a99" },
    ]) {
      expect(decodeInput({ cwd, operation })).toEqual({ cwd, operation });
    }
    for (const operation of [
      { type: "create", relativePath: "", kind: "file" },
      { type: "create", relativePath: "a", kind: "symlink" },
      { type: "move", fromPath: "a", toPath: "" },
      { type: "delete", relativePath: "a" },
    ]) {
      expect(() => decodeInput({ cwd, operation })).toThrow();
    }
  });

  it("round-trips a failure with its category", () => {
    const codec = Schema.toCodecJson(ProjectMutateEntryError);
    const error = new ProjectMutateEntryError({
      cwd: "/workspace",
      failure: "already-exists",
      relativePath: "notes.md",
      message: "'notes.md' already exists.",
    });
    const decoded = Schema.decodeSync(codec)(Schema.encodeSync(codec)(error));
    expect(decoded).toBeInstanceOf(ProjectMutateEntryError);
    expect(decoded).toMatchObject({ failure: "already-exists", relativePath: "notes.md" });
  });
});

const decodeFaviconPath = Schema.decodeUnknownEffect(ProjectFaviconPath);

effectIt.effect("project favicon paths accept only supported image files", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath("brand/icon.svg"), "brand/icon.svg");
    assert.strictEqual(
      yield* decodeFaviconPath("Resources/AppIcon.icns"),
      "Resources/AppIcon.icns",
    );
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath(".env")))._tag, "Failure");
  }),
);

const encodeProjectShell = Schema.encodeEffect(OrchestrationProjectShell);

effectIt.effect("project favicon paths keep edge whitespace in file names", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath(" logo.png"), " logo.png");
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath("   ")))._tag, "Failure");
    const shell = yield* decodeProjectShell({
      id: "project-1",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      scripts: [],
      faviconPath: " logo.png",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(shell.faviconPath, " logo.png");
  }),
);
const decodeReceivedIcon = Schema.decodeUnknownEffect(ReceivedProjectIcon);
const decodeProjectShell = Schema.decodeUnknownEffect(OrchestrationProjectShell);

effectIt.effect("an icon kind from a newer server shows the default icon", () =>
  Effect.gen(function* () {
    assert.isNull(yield* decodeReceivedIcon({ kind: "image", url: "https://example.com/a.png" }));
    const shell = yield* decodeProjectShell({
      id: "project-1",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      scripts: [],
      projectIcon: { kind: "image", url: "https://example.com/a.png" },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.isNull(shell.projectIcon);
    const broken = yield* Effect.exit(decodeReceivedIcon({ kind: "emoji" }));
    assert.strictEqual(broken._tag, "Failure");
  }),
);

effectIt.effect(
  "project shells accept older servers without ownership and retain an assistant owner",
  () =>
    Effect.gen(function* () {
      const project = {
        id: "project-ownership",
        title: "Project",
        workspaceRoot: "/tmp/project",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      assert.strictEqual((yield* decodeProjectShell(project)).assistantId, undefined);
      const owned = yield* decodeProjectShell({ ...project, assistantId: "assistant-owner" });
      assert.strictEqual(owned.assistantId, "assistant-owner");
      assert.strictEqual((yield* encodeProjectShell(owned)).assistantId, "assistant-owner");
    }),
);
