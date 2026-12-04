import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { parseXcodeProjectFile, XcodeProjectFileFromJson } from "./xcodeProjectFile.ts";

const decodeJson = Schema.decodeUnknownSync(XcodeProjectFileFromJson);

describe("XcodeProjectFileFromJson", () => {
  it("decodes lenient JSONC with comments and trailing commas", () => {
    const decoded = decodeJson(`{
      // team scripts
      "iconPath": "assets/logo.svg",
      "scripts": [
        { "name": "Dev", "command": "pnpm dev", "stopOnSettle": true, },
      ],
    }`);

    expect(decoded.iconPath).toBe("assets/logo.svg");
    expect(decoded.scripts?.[0]).toEqual({ name: "Dev", command: "pnpm dev", stopOnSettle: true });
  });
});

describe("parseXcodeProjectFile", () => {
  it("reads project defaults from JSONC with a URL in a block comment", () => {
    expect(
      parseXcodeProjectFile(`{
        /* See https://example.com/schema/xcode.json */
        "defaultThreadEnvMode": "worktree"
      }`),
    ).toEqual({ defaultThreadEnvMode: "worktree" });
  });
});
