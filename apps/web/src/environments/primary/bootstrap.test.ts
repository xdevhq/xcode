import { ConnectionBlockedError } from "@xcode/client-runtime/connection";
import { EnvironmentId } from "@xcode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { attachedPrimaryIdentityError } from "../../connection/platform";
import { resolvePrimaryEnvironmentHttpUrl } from ".";
import { readPrimaryEnvironmentTarget } from "./target";

function installTestBrowser(url: string) {
  vi.stubGlobal("window", {
    location: new URL(url),
    history: {
      replaceState: vi.fn(),
    },
  });
}

describe("environmentBootstrap", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    installTestBrowser("http://localhost/");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uses https descriptor urls when the primary environment uses wss", () => {
    vi.stubEnv("VITE_HTTP_URL", "https://remote.example.com");
    vi.stubEnv("VITE_WS_URL", "wss://remote.example.com");

    expect(resolvePrimaryEnvironmentHttpUrl("/.well-known/xcode/environment")).toBe(
      "https://remote.example.com/.well-known/xcode/environment",
    );
  });

  function installAttachedDesktop(input: { readonly environmentId?: string }) {
    vi.stubGlobal("window", {
      location: new URL("http://127.0.0.1:5733/"),
      history: { replaceState: vi.fn() },
      desktopBridge: {
        getLocalEnvironmentEnabled: () => true,
        getLocalEnvironmentBootstraps: () => [
          {
            id: "primary",
            label: "External",
            httpBaseUrl: "http://127.0.0.1:4773",
            wsBaseUrl: "ws://127.0.0.1:4773",
            ownership: "attached",
            ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
            attachmentRevision: "revision-1",
          },
        ],
        getLocalEnvironmentBearerToken: async () => "attached-bearer",
      },
    });
  }

  it("sends attached loopback requests straight to the attached server, not the dev proxy", () => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "http://127.0.0.1:5733");
    installAttachedDesktop({ environmentId: "environment-local" });

    expect(resolvePrimaryEnvironmentHttpUrl("/.well-known/xcode/environment")).toBe(
      "http://127.0.0.1:4773/.well-known/xcode/environment",
    );
    expect(
      attachedPrimaryIdentityError(
        readPrimaryEnvironmentTarget()!,
        EnvironmentId.make("environment-local"),
      ),
    ).toBeNull();
  });

  it("refuses a different server answering at the attached address", () => {
    installAttachedDesktop({ environmentId: "environment-expected" });

    const error = attachedPrimaryIdentityError(
      readPrimaryEnvironmentTarget()!,
      EnvironmentId.make("environment-local"),
    );
    expect(error).toBeInstanceOf(ConnectionBlockedError);
    expect(error?.reason).toBe("configuration");
    expect(error?.message).toContain(
      "A different X Code server is answering at the attached address",
    );
  });

  it("fails closed when an attached bootstrap has no identity", () => {
    installAttachedDesktop({});

    expect(() => readPrimaryEnvironmentTarget()).toThrow(
      "The attached X Code server is missing its identity",
    );
  });
});
