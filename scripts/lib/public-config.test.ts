// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadRepoEnv } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "XCODEAPP_MOBILE_OTLP_TRACES_DATASET=dataset_root\nXCODEAPP_MOBILE_OTLP_TRACES_URL=https://root.example.test\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "XCODEAPP_MOBILE_OTLP_TRACES_URL=https://local.example.test\n",
    );

    expect(loadRepoEnv({ baseEnv: {}, repoRoot })).toMatchObject({
      XCODEAPP_MOBILE_OTLP_TRACES_URL: "https://local.example.test",
      EXPO_PUBLIC_OTLP_TRACES_DATASET: "dataset_root",
    });
    expect(
      loadRepoEnv({
        baseEnv: { XCODEAPP_MOBILE_OTLP_TRACES_URL: "https://ci.example.test" },
        repoRoot,
      }),
    ).toMatchObject({
      XCODEAPP_MOBILE_OTLP_TRACES_URL: "https://ci.example.test",
      EXPO_PUBLIC_OTLP_TRACES_URL: "https://ci.example.test",
      XCODEAPP_MOBILE_OTLP_TRACES_DATASET: "dataset_root",
    });
  });
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "xcode-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
