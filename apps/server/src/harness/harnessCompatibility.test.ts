import { assert, describe, it } from "@effect/vitest";
import { HarnessDriverKind, HarnessInstanceId, type ServerHarness } from "@xcode/contracts";
import * as ModelManifest from "./ModelManifest.ts";
import {
  applyHarnessCompatibility,
  HarnessCompatibilityPolicy,
  resolveHarnessCompatibility,
} from "./harnessCompatibility.ts";
const driver = HarnessDriverKind.make("codex");
const policy: HarnessCompatibilityPolicy = {
  driver,
  xcodeCodeRange: ">=0.0.0",
  recommendedVersion: "2.0.0",
  recommendedRange: ">=2.0.0 <3.0.0",
  ranges: [
    { range: "<1.0.0", status: "broken" },
    { range: ">=1.0.0 <1.5.0", status: "unsupported" },
    { range: ">=1.5.0 <2.0.0", status: "graceful" },
    { range: ">=2.0.0 <3.0.0", status: "supported" },
  ],
};
const harness: ServerHarness = {
  driver,
  instanceId: HarnessInstanceId.make("codex-work"),
  enabled: true,
  installed: true,
  version: "0.9.0",
  status: "error",
  message: "Authentication failed",
  checkedAt: "2026-09-22T00:00:00Z",
  auth: { status: "unauthenticated" },
  models: [],
  skills: [],
  slashCommands: [],
};

describe("provider compatibility", () => {
  it("keeps releases before V2 on the OpenCode 1 policy they shipped with", () => {
    // Older builds fetch main's manifest; their V1 orchestrator cannot drive OpenCode 2.
    const opencode = HarnessDriverKind.make("opencode");
    for (const [version, expected] of [
      ["1.14.19", "supported"],
      ["2.0.18", "broken"],
      ["1.14.18", "broken"],
    ] as const) {
      const advisory = resolveHarnessCompatibility(
        ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
        opencode,
        version,
        "0.0.45",
      );
      assert.strictEqual(advisory?.status, expected, `OpenCode ${version} on 0.0.45`);
      assert.strictEqual(advisory?.recommendedVersion, "1.14.19");
    }
    // The current policy rates a prerelease or build by its base version.
    for (const [version, expected] of [
      ["1.13.0-beta.1", "broken"],
      ["1.13.0+abc123", "broken"],
      ["2.1.0-rc.1", "supported"],
    ] as const) {
      assert.strictEqual(
        resolveHarnessCompatibility(
          ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
          opencode,
          version,
        )?.status,
        expected,
        `OpenCode ${version}`,
      );
    }
    assert.isUndefined(
      resolveHarnessCompatibility(
        ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
        HarnessDriverKind.make("pi"),
        "1.0.0",
        "0.0.45",
      ),
    );
  });

  it("compares Cursor build dates without treating semver prereleases as stable", () => {
    const cursor = HarnessDriverKind.make("cursor");
    const cursorPolicy: HarnessCompatibilityPolicy = {
      driver: cursor,
      xcodeCodeRange: policy.xcodeCodeRange,
      versionPattern: "^(\\d{4}\\.\\d{2}\\.\\d{2})-[a-f0-9]+$",
      ranges: [
        { range: "<2026.05.09", status: "unsupported" },
        { range: ">=2026.05.09", status: "supported" },
      ],
    };
    for (const [version, expected] of [
      ["2026.05.08-a1b2c3d", "unsupported"],
      ["2026.05.09-a1b2c3d", "supported"],
      ["2026.09.22-f2b0fcd", "supported"],
      ["2026.05.09", "supported"],
      ["2026.05.09-beta.1", "unknown"],
    ] as const) {
      assert.strictEqual(
        resolveHarnessCompatibility([cursorPolicy], cursor, version)?.status,
        expected,
      );
    }
    assert.strictEqual(
      resolveHarnessCompatibility([policy], driver, "2.0.0-a1b2c3d")?.status,
      "unknown",
    );
  });

  it("classifies boundaries and treats unlisted versions and release tags as unknown", () => {
    for (const [version, expected] of [
      ["0.9.9", "broken"],
      ["1.0.0", "unsupported"],
      ["1.5.0", "graceful"],
      ["2.0.0", "supported"],
      ["v2.0.0", "supported"],
      ["3.0.0", "unknown"],
      ["2.0.0-beta.1", "unknown"],
      [null, "unknown"],
    ] as const) {
      assert.strictEqual(resolveHarnessCompatibility([policy], driver, version)?.status, expected);
    }
  });

  it("relaxes remote policy without losing probe errors, and falls back when a policy is omitted", () => {
    const broken = applyHarnessCompatibility(harness, [], [policy]);
    assert.strictEqual(broken.compatibilityAdvisory?.status, "broken");
    const relaxed = { ...policy, ranges: [{ range: ">=0.0.0", status: "supported" as const }] };
    const supported = applyHarnessCompatibility(broken, [relaxed], [policy]);
    assert.strictEqual(supported.compatibilityAdvisory?.status, "supported");
    assert.strictEqual(supported.status, "error");
    assert.strictEqual(supported.message, "Authentication failed");
    assert.strictEqual(
      applyHarnessCompatibility(supported, [{ ...policy, xcodeCodeRange: "<0.0.0" }], [policy])
        .compatibilityAdvisory?.status,
      "broken",
    );
    const removed = applyHarnessCompatibility(supported, [], []);
    assert.isUndefined(removed.compatibilityAdvisory);
    assert.strictEqual(removed.status, "error");
    assert.strictEqual(removed.message, "Authentication failed");
    assert.isUndefined(
      applyHarnessCompatibility({ ...broken, enabled: false }, [], [policy]).compatibilityAdvisory,
    );
    assert.isUndefined(
      applyHarnessCompatibility({ ...broken, installed: false }, [], [policy])
        .compatibilityAdvisory,
    );
  });
});
