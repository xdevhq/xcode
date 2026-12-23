import { describe, expect, it } from "vite-plus/test";
import { HarnessDriverKind, HarnessInstanceId, type ServerHarness } from "@xcode/contracts";
import {
  dismissHarnessStatusBannerForSession,
  getHarnessStatusBannerKey,
  getHarnessStatusDismissalKey,
  isHarnessStatusBannerDismissedForSession,
  shouldShowHarnessStatusBanner,
  welcomeSetupFor,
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
});

describe("welcomeSetupFor", () => {
  it("sends a CLI that was never installed, or a signed-out one, to Welcome when the server can set it up", () => {
    const canSetUp = { canInstall: true, canAuthenticate: true };
    const missing = { installed: false, status: "error", auth: { status: "unknown" } } as const;
    const signedOut = { status: "error", auth: { status: "unauthenticated" } } as const;
    expect(welcomeSetupFor({ ...harness, ...missing, setup: canSetUp })).toBe("install");
    expect(welcomeSetupFor({ ...harness, ...signedOut, setup: canSetUp })).toBe("signIn");
    // An older server keeps the usual banner with its PATH advice.
    expect(welcomeSetupFor({ ...harness, ...missing })).toBe(null);
    expect(welcomeSetupFor({ ...harness, ...signedOut })).toBe(null);
    expect(welcomeSetupFor({ ...harness, setup: canSetUp })).toBe(null);
  });

  it("does not offer setup before the provider's first check has finished", () => {
    const notCheckedYet = {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Claude harness status has not been checked in this session yet.",
      setup: { canInstall: true, canAuthenticate: true },
    } as const;
    expect(welcomeSetupFor({ ...harness, ...notCheckedYet })).toBe(null);
  });
});
