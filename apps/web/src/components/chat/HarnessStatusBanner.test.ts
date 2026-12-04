import { describe, expect, it } from "vite-plus/test";
import { HarnessDriverKind, HarnessInstanceId, type ServerHarness } from "@xcode/contracts";
import {
  dismissHarnessStatusBannerForSession,
  getHarnessStatusBannerKey,
  getHarnessStatusDismissalKey,
  getHarnessStatusMessage,
  isHarnessStatusBannerDismissedForSession,
  shouldShowHarnessStatusBanner,
} from "./HarnessStatusBanner";

const harness: ServerHarness = {
  instanceId: HarnessInstanceId.make("codex-work"),
  driver: HarnessDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-22T00:00:00Z",
  models: [],
  skills: [],
  slashCommands: [],
  compatibilityAdvisory: {
    status: "unsupported",
    message: "Unsupported version. Use 2.0.0.",
    recommendedVersion: "2.0.0",
    recommendedRange: null,
  },
};

function shownAfterDismissing(dismissed: ServerHarness, shown: ServerHarness): boolean {
  return shouldShowHarnessStatusBanner(
    shown,
    getHarnessStatusBannerKey(shown) === getHarnessStatusBannerKey(dismissed),
  );
}

describe("compatibility banners", () => {
  it("shows and dismisses a warning on a healthy provider, then clears it after policy relaxation", () => {
    expect(shouldShowHarnessStatusBanner(harness, false)).toBe(true);
    expect(shownAfterDismissing(harness, harness)).toBe(false);
    expect(shownAfterDismissing(harness, { ...harness, version: "1.0.1" })).toBe(true);
    const relaxed: ServerHarness = {
      ...harness,
      compatibilityAdvisory: {
        ...harness.compatibilityAdvisory!,
        status: "supported",
        message: null,
      },
    };
    expect(getHarnessStatusBannerKey(relaxed)).toBeNull();
    expect(getHarnessStatusBannerKey({ ...harness, status: "disabled" })).toBeNull();
    expect(
      getHarnessStatusBannerKey({
        ...harness,
        compatibilityAdvisory: { ...harness.compatibilityAdvisory!, status: "graceful" },
      }),
    ).toBeNull();
  });

  it("shows downgrade guidance instead of a broken OpenCode inventory timeout", () => {
    const message = "This provider version is known to be incompatible. Use 1.14.19.";
    const broken: ServerHarness = {
      ...harness,
      driver: HarnessDriverKind.make("opencode"),
      version: "2.0.3",
      status: "error",
      auth: { status: "unknown" },
      message: "Failed to load OpenCode provider inventory: Timed out waiting for server start.",
      compatibilityAdvisory: {
        status: "broken",
        message,
        recommendedVersion: "1.14.19",
        recommendedRange: ">=1.14.19 <2.0.0",
      },
    };
    expect(shouldShowHarnessStatusBanner(broken, false)).toBe(true);
    const timeoutOnly: ServerHarness = {
      ...broken,
      compatibilityAdvisory: {
        ...broken.compatibilityAdvisory!,
        status: "supported",
        message: null,
      },
    };
    expect(shownAfterDismissing(timeoutOnly, broken)).toBe(true);
    expect(shownAfterDismissing(broken, broken)).toBe(false);
    expect(
      shownAfterDismissing(broken, {
        ...broken,
        compatibilityAdvisory: { ...broken.compatibilityAdvisory!, message: "Use 1.14.20." },
      }),
    ).toBe(true);
    expect(getHarnessStatusMessage(broken)).toBe(message);
    expect(
      getHarnessStatusMessage({
        ...broken,
        compatibilityAdvisory: {
          ...broken.compatibilityAdvisory!,
          status: "supported",
          message: null,
        },
      }),
    ).toBe(broken.message);
    expect(getHarnessStatusMessage({ ...broken, auth: { status: "unauthenticated" } })).toBe(
      broken.message,
    );
  });
});

describe("banner dismissal", () => {
  const { compatibilityAdvisory: _advisory, ...healthy } = harness;
  const failing: ServerHarness = {
    ...healthy,
    instanceId: HarnessInstanceId.make("codex-dismissal"),
    status: "error",
    message: "Could not start Codex CLI.",
  };

  it("keeps a dismissed status hidden in other views until the status changes", () => {
    const key = getHarnessStatusDismissalKey("environment-a", failing);
    expect(isHarnessStatusBannerDismissedForSession(key)).toBe(false);

    dismissHarnessStatusBannerForSession(key);

    expect(
      isHarnessStatusBannerDismissedForSession(
        getHarnessStatusDismissalKey("environment-a", failing),
      ),
    ).toBe(true);
    expect(
      isHarnessStatusBannerDismissedForSession(
        getHarnessStatusDismissalKey("environment-a", { ...failing, message: "Codex exited." }),
      ),
    ).toBe(false);
  });

  it("keeps a dismissal to the environment it was taken in", () => {
    dismissHarnessStatusBannerForSession(getHarnessStatusDismissalKey("environment-c", failing));

    expect(
      isHarnessStatusBannerDismissedForSession(
        getHarnessStatusDismissalKey("environment-d", failing),
      ),
    ).toBe(false);
  });
});
