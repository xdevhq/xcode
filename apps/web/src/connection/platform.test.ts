import {
  AuthStandardClientScopes,
  EnvironmentId,
  type DesktopBridge,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentTarget,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type DesktopEnvironmentBootstrap,
} from "@xcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { afterEach, vi } from "vite-plus/test";
import { ConnectionBlockedError, ConnectionTransientError } from "@xcode/client-runtime/connection";

import {
  attachedPrimaryIdentityError,
  canRetainCachedPlatformRegistrationAfterRefreshFailure,
  canReuseCachedPlatformRegistration,
  primaryCredentialPinFor,
  isRejectedSecondaryBootstrap,
  nextRejectedSecondaryBootstrap,
  prepareDesktopSshEnvironment,
  provisionDesktopSshEnvironment,
  secondaryRegistrationsToRetainAfterTopologyRead,
  readPinnedPrimaryBearer,
} from "./platform.ts";
import { APP_VERSION } from "../branding.ts";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

const TARGET: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "devbox.example.test",
  username: "developer",
  port: 22,
};

const SSH_BOOTSTRAP = {
  target: TARGET,
  httpBaseUrl: "http://127.0.0.1:3201/",
  wsBaseUrl: "ws://127.0.0.1:3201/",
  pairingToken: "abandoned-token",
};

function pendingSetup() {
  let resolve!: (bootstrap: DesktopSshEnvironmentBootstrap) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<DesktopSshEnvironmentBootstrap>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeBridge(
  calls: string[],
  options?: {
    readonly failDescriptor?: boolean;
    readonly savedTokenRejected?: boolean;
    readonly savedTokenPermissions?: ReadonlyArray<string>;
  },
): DesktopBridge {
  return {
    getClientPlatform: () => "linux",
    getLocalEnvironmentEnabled: () => true,
    ensureSshEnvironment: async (
      target: DesktopSshEnvironmentTarget,
      ensureOptions?: { issuePairingToken?: boolean; claimTunnel?: boolean },
    ) => {
      calls.push("ensure");
      return {
        target,
        httpBaseUrl: "http://127.0.0.1:3201/",
        wsBaseUrl: "ws://127.0.0.1:3201/",
        pairingToken: ensureOptions?.issuePairingToken === true ? "pairing-token" : null,
        ...(ensureOptions?.claimTunnel === true ? { tunnelClaim: "claim" } : {}),
      };
    },
    releaseSshTunnelClaim: async (claim: string) => {
      calls.push(`release:${claim}`);
    },
    disconnectSshEnvironment: async () => {
      calls.push("disconnect");
    },
    fetchSshSessionState: async () => {
      calls.push("session");
      return {
        authenticated: options?.savedTokenRejected !== true,
        permissions: options?.savedTokenPermissions ?? AuthStandardClientScopes,
      };
    },
    fetchSshEnvironmentDescriptor: async () => {
      calls.push("descriptor");
      if (options?.failDescriptor === true) {
        throw new Error("descriptor unavailable");
      }
      return {
        environmentId: EnvironmentId.make("environment-ssh"),
        label: "SSH environment",
        platform: {
          os: "linux",
          arch: "x64",
        },
        serverVersion: "0.0.0-test",
        capabilities: {
          repositoryIdentity: true,
        },
      };
    },
    bootstrapSshBearerSession: async () => {
      calls.push("token");
      return {
        access_token: "bearer-token",
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: 3_600,
        scope: AuthStandardClientScopes.join(" "),
      };
    },
  } as unknown as DesktopBridge;
}

describe("desktop SSH pairing", () => {
  it.effect(
    "releases the tunnel without consuming the credential when adding a route to a different machine",
    () =>
      Effect.gen(function* () {
        const calls: string[] = [];

        const error = yield* provisionDesktopSshEnvironment(
          makeBridge(calls),
          TARGET,
          EnvironmentId.make("some-other-machine"),
          true,
        ).pipe(Effect.flip);

        expect(error).toMatchObject({ reason: "configuration" });
        expect(calls).toEqual(["ensure", "descriptor", "release:claim"]);
      }),
  );

  it.effect.each(["fetchSshEnvironmentDescriptor"] as const)(
    "releases the tunnel when interrupted during %s",
    (operation) =>
      Effect.gen(function* () {
        const calls: string[] = [];
        const bridge = makeBridge(calls);
        const reached = Promise.withResolvers<void>();
        vi.spyOn(bridge, operation).mockImplementation(() => {
          reached.resolve();
          return new Promise<never>(() => {});
        });
        const pending = yield* Effect.forkChild(
          provisionDesktopSshEnvironment(bridge, TARGET, undefined, true),
        );
        yield* Effect.promise(() => reached.promise);
        yield* Fiber.interrupt(pending);
        expect(calls.at(-1)).toBe("release:claim");
      }),
  );

  it.effect("exchanges one setup credential after repeated interrupted provisions", () =>
    Effect.gen(function* () {
      const bridge = makeBridge([]);
      const setup = pendingSetup();
      const ensure = vi.spyOn(bridge, "ensureSshEnvironment").mockReturnValue(setup.promise);
      const exchange = vi.spyOn(bridge, "bootstrapSshBearerSession");
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const interrupted = yield* Effect.forkChild(
          provisionDesktopSshEnvironment(bridge, TARGET),
          { startImmediately: true },
        );
        yield* Fiber.interrupt(interrupted);
      }

      const retry = yield* Effect.forkChild(provisionDesktopSshEnvironment(bridge, TARGET), {
        startImmediately: true,
      });
      setup.resolve(SSH_BOOTSTRAP);
      const provisioned = yield* Fiber.join(retry);

      expect(provisioned.bearerToken).toBe("bearer-token");
      expect(ensure).toHaveBeenCalledExactlyOnceWith(TARGET, { issuePairingToken: true });
      expect(exchange).toHaveBeenCalledExactlyOnceWith(
        SSH_BOOTSTRAP.httpBaseUrl,
        "abandoned-token",
      );
    }),
  );

  it.effect("starts fresh after an abandoned setup settles in success or failure", () =>
    Effect.gen(function* () {
      for (const outcome of ["success", "failure"]) {
        const bridge = makeBridge([]);
        const setup = pendingSetup();
        const ensure = vi.spyOn(bridge, "ensureSshEnvironment").mockReturnValueOnce(setup.promise);
        const exchange = vi.spyOn(bridge, "bootstrapSshBearerSession");
        const interrupted = yield* Effect.forkChild(
          provisionDesktopSshEnvironment(bridge, TARGET),
          { startImmediately: true },
        );
        yield* Fiber.interrupt(interrupted);
        if (outcome === "success") setup.resolve(SSH_BOOTSTRAP);
        else setup.reject(new Error("remote launch failed"));
        yield* Effect.promise(() =>
          setup.promise.then(
            () => undefined,
            () => undefined,
          ),
        );

        const provisioned = yield* provisionDesktopSshEnvironment(bridge, TARGET);

        expect(provisioned.bearerToken).toBe("bearer-token");
        expect(ensure).toHaveBeenCalledTimes(2);
        expect(exchange).toHaveBeenCalledExactlyOnceWith(
          SSH_BOOTSTRAP.httpBaseUrl,
          "pairing-token",
        );
      }
    }),
  );

  const failPairing = (serverVersion: string, message: string) => {
    const bridge = makeBridge([]);
    const fetchDescriptor = bridge.fetchSshEnvironmentDescriptor;
    vi.spyOn(bridge, "fetchSshEnvironmentDescriptor").mockImplementation(async (url) => ({
      ...(await fetchDescriptor(url)),
      serverVersion,
    }));
    vi.spyOn(bridge, "bootstrapSshBearerSession").mockRejectedValue(new Error(message));
    return provisionDesktopSshEnvironment(bridge, TARGET).pipe(Effect.flip);
  };
  const PAIRING_500 =
    "[ssh_http:500] SSH remote API request failed during bootstrap-bearer-session.";

  it.effect("blocks with both versions when a server on another build rejects pairing", () =>
    Effect.gen(function* () {
      const error = yield* failPairing("0.0.46-nightly.20261004.2652", PAIRING_500);

      expect(error).toBeInstanceOf(ConnectionBlockedError);
      expect(error.detail).toContain("0.0.46-nightly.20261004.2652");
      expect(error.detail).toContain(APP_VERSION);
    }),
  );

  it.effect("keeps retrying pairing failures that are not a version mismatch", () =>
    Effect.gen(function* () {
      expect(yield* failPairing(APP_VERSION, PAIRING_500)).toBeInstanceOf(ConnectionTransientError);
      expect(
        yield* failPairing(
          "0.0.46-nightly.20261004.2652",
          "SSH remote API request failed during bootstrap-bearer-session.",
        ),
      ).toBeInstanceOf(ConnectionTransientError);
    }),
  );

  it.effect("reconnects with the saved token while it holds every standard scope", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const bridge = makeBridge(calls);
      const ensure = vi.spyOn(bridge, "ensureSshEnvironment");
      const prepared = yield* prepareDesktopSshEnvironment(bridge, {
        target: TARGET,
        expectedEnvironmentId: EnvironmentId.make("environment-ssh"),
        bearerToken: "saved-token",
      });

      expect(prepared.bearerToken).toBe("saved-token");
      expect(ensure).toHaveBeenCalledExactlyOnceWith(TARGET, { issuePairingToken: false });
      expect(calls).toEqual(["ensure", "descriptor", "session"]);
    }),
  );

  it.effect("pairs again when the host no longer accepts the saved token", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const prepared = yield* prepareDesktopSshEnvironment(
        makeBridge(calls, { savedTokenRejected: true }),
        {
          target: TARGET,
          expectedEnvironmentId: EnvironmentId.make("environment-ssh"),
          bearerToken: "saved-token",
        },
      );

      expect(prepared.bearerToken).toBe("bearer-token");
      expect(calls).toEqual(["ensure", "descriptor", "session", "ensure", "descriptor", "token"]);
    }),
  );

  it.effect("pairs again when the saved token predates a standard scope", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const prepared = yield* prepareDesktopSshEnvironment(
        makeBridge(calls, {
          savedTokenPermissions: ["orchestration:read", "orchestration:operate"],
        }),
        {
          target: TARGET,
          expectedEnvironmentId: EnvironmentId.make("environment-ssh"),
          bearerToken: "saved-token",
        },
      );

      expect(prepared.bearerToken).toBe("bearer-token");
      expect(calls).toEqual(["ensure", "descriptor", "session", "ensure", "descriptor", "token"]);
    }),
  );

  it.effect("stops before sending the saved token or pairing on a different machine", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const error = yield* prepareDesktopSshEnvironment(makeBridge(calls), {
        target: TARGET,
        expectedEnvironmentId: EnvironmentId.make("some-other-machine"),
        bearerToken: "saved-token",
      }).pipe(Effect.flip);

      expect(error).toMatchObject({ reason: "configuration" });
      expect(calls).toEqual(["ensure", "descriptor"]);
    }),
  );
});

describe("desktop-local bearer cache", () => {
  const registration = {} as never;

  it("retains only unexpired secondaries after a topology read failure", () => {
    const valid = {
      expiresAtEpochMs: 20_000,
      signature: "valid-secondary",
      registration,
      refreshAtEpochMs: 15_000,
    };
    const previous = new Map([
      ["valid-secondary", valid],
      [
        "expired-secondary",
        {
          expiresAtEpochMs: 10_000,
          signature: "expired-secondary",
          registration,
          refreshAtEpochMs: 5_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Failure", cause: new Error("IPC unavailable") },
        10_000,
      ),
    ).toEqual(new Map([["valid-secondary", valid]]));
  });

  it("treats a successful empty topology as authoritative removal", () => {
    const previous = new Map([
      [
        "secondary",
        {
          expiresAtEpochMs: 20_000,
          signature: "secondary",
          registration,
          refreshAtEpochMs: 15_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Success", primary: null, secondaries: [] },
        10_000,
      ),
    ).toEqual(new Map());
  });
});

describe("rejected desktop-local bootstrap tokens", () => {
  it("retries at once when the token or endpoint changes", () => {
    const rejected = nextRejectedSecondaryBootstrap(undefined, "http://a|ws://a|old-token", 0);

    expect(isRejectedSecondaryBootstrap(rejected, "http://a|ws://a|new-token", 1)).toBe(false);
    expect(isRejectedSecondaryBootstrap(rejected, "http://b|ws://b|old-token", 1)).toBe(false);
    expect(isRejectedSecondaryBootstrap(undefined, "http://a|ws://a|old-token", 1)).toBe(false);
    expect(nextRejectedSecondaryBootstrap(rejected, "http://a|ws://a|new-token", 1).delayMs).toBe(
      60_000,
    );
  });
});

describe("desktop-local bearer cache across token changes", () => {
  it("keeps a live bearer when only the bootstrap token rotates", () => {
    const cached = {
      signature: "http://a|ws://a",
      registration: {} as never,
      expiresAtEpochMs: 20_000,
      refreshAtEpochMs: 15_000,
    };

    expect(canReuseCachedPlatformRegistration(cached, "http://a|ws://a", 10_000)).toBe(true);
    expect(
      canRetainCachedPlatformRegistrationAfterRefreshFailure(cached, "http://a|ws://a", 16_000),
    ).toBe(true);
    expect(canReuseCachedPlatformRegistration(cached, "http://b|ws://b", 10_000)).toBe(false);
  });
});

describe("attached primary pinning", () => {
  const attached = {
    httpBaseUrl: "http://127.0.0.1:4773",
    wsBaseUrl: "ws://127.0.0.1:4773",
    environmentId: EnvironmentId.make("environment-attached"),
    attachmentRevision: "revision-1",
  };
  const resolved = {
    source: "desktop-attached" as const,
    target: { httpBaseUrl: "http://127.0.0.1:4773/", wsBaseUrl: "ws://127.0.0.1:4773/" },
    attached,
  };

  it("blocks instead of registering a different server at the attached address", () => {
    expect(
      attachedPrimaryIdentityError(resolved, EnvironmentId.make("environment-attached")),
    ).toBeNull();
    const error = attachedPrimaryIdentityError(resolved, EnvironmentId.make("environment-other"));
    expect(error).toBeInstanceOf(ConnectionBlockedError);
    expect(error?.reason).toBe("configuration");
    expect(
      attachedPrimaryIdentityError(
        { source: "desktop-managed", target: resolved.target },
        EnvironmentId.make("environment-other"),
      ),
    ).toBeNull();
  });

  it("pins a broker credential request to the exact registered destination", () => {
    const environmentId = EnvironmentId.make("environment-attached");
    const registeredA = {
      environmentId,
      httpBaseUrl: resolved.target.httpBaseUrl,
      wsBaseUrl: resolved.target.wsBaseUrl,
      attached,
    };
    const requestA = {
      environmentId,
      httpBaseUrl: registeredA.httpBaseUrl,
      socketUrl: "ws://127.0.0.1:4773/ws?client=web&mode=direct",
    };
    expect(primaryCredentialPinFor(requestA, registeredA)).toEqual({
      _tag: "Pinned",
      attached,
    });

    // The registration moved to B while request A was still in flight.
    const attachedB = {
      ...attached,
      httpBaseUrl: "http://127.0.0.1:4774",
      wsBaseUrl: "ws://127.0.0.1:4774",
      attachmentRevision: "revision-2",
    };
    const registeredB = {
      environmentId,
      httpBaseUrl: "http://127.0.0.1:4774/",
      wsBaseUrl: "ws://127.0.0.1:4774/",
      attached: attachedB,
    };
    const refusedA = primaryCredentialPinFor(requestA, registeredB);
    expect(refusedA._tag).toBe("Refused");
    if (refusedA._tag === "Refused") expect(refusedA.error.reason).toBe("configuration");
    expect(
      primaryCredentialPinFor(
        {
          environmentId,
          httpBaseUrl: registeredB.httpBaseUrl,
          socketUrl: "ws://127.0.0.1:4774/ws?client=web",
        },
        registeredB,
      ),
    ).toEqual({ _tag: "Pinned", attached: attachedB });

    expect(
      primaryCredentialPinFor(
        { ...requestA, environmentId: EnvironmentId.make("environment-other") },
        registeredA,
      )._tag,
    ).toBe("Refused");
    expect(
      primaryCredentialPinFor({ ...requestA, socketUrl: "ws://127.0.0.1:4773/other" }, registeredA)
        ._tag,
    ).toBe("Refused");
    expect(primaryCredentialPinFor(requestA, undefined)._tag).toBe("Refused");
  });
});

describe("desktop primary bearer refresh", () => {
  const MANAGED = { _tag: "Pinned", attached: undefined } as const;
  const PRIMARY_BOOTSTRAP: DesktopEnvironmentBootstrap = {
    id: PRIMARY_LOCAL_ENVIRONMENT_ID,
    label: "Local",
    httpBaseUrl: "http://127.0.0.1:3773",
    wsBaseUrl: "ws://127.0.0.1:3773",
    bootstrapToken: "desktop-bootstrap-token",
  };

  function installDesktopWindow(
    getLocalEnvironmentBootstraps: () => readonly DesktopEnvironmentBootstrap[],
    getLocalEnvironmentBearerToken: DesktopBridge["getLocalEnvironmentBearerToken"] = async () =>
      "desktop-bearer-token",
    forgetLocalEnvironmentBearerToken: DesktopBridge["forgetLocalEnvironmentBearerToken"] = async () => {},
  ) {
    vi.stubGlobal("window", {
      location: { origin: "xcode://app", href: "xcode://app/" },
      desktopBridge: {
        getLocalEnvironmentEnabled: () => true,
        getLocalEnvironmentBootstraps,
        getLocalEnvironmentBearerToken,
        forgetLocalEnvironmentBearerToken,
      } as unknown as DesktopBridge,
    });
  }

  function installStalledSessionFetch() {
    const requestSignal = Promise.withResolvers<AbortSignal>();
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal;
        if (signal) requestSignal.resolve(signal);
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }),
    );
    installDesktopWindow(() => [PRIMARY_BOOTSTRAP]);
    return requestSignal.promise;
  }

  it.effect("replaces a revoked bearer token before connecting", () =>
    Effect.gen(function* () {
      let currentToken = "desktop-bearer-token-1";
      const forgetBearerToken = vi.fn(async (token: string) => {
        if (token === currentToken) currentToken = "desktop-bearer-token-2";
      });
      installDesktopWindow(
        () => [PRIMARY_BOOTSTRAP],
        async () => currentToken,
        forgetBearerToken,
      );
      const sessionChecks: Array<{ authorization: string | null; authenticated: boolean }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          const authorization = new Headers(init?.headers).get("authorization");
          const authenticated = authorization === "Bearer desktop-bearer-token-2";
          sessionChecks.push({ authorization, authenticated });
          return Response.json({
            authenticated,
            auth: {
              policy: "desktop-managed-local",
              bootstrapMethods: ["desktop-bootstrap"],
              sessionMethods: ["bearer-access-token"],
              sessionCookieName: "xcode_session",
            },
          });
        }),
      );

      expect(yield* readPinnedPrimaryBearer(MANAGED)).toEqual(
        Option.some("desktop-bearer-token-2"),
      );
      expect(forgetBearerToken.mock.calls).toEqual([["desktop-bearer-token-1"]]);
      expect(sessionChecks).toEqual([
        { authorization: "Bearer desktop-bearer-token-1", authenticated: false },
        { authorization: "Bearer desktop-bearer-token-2", authenticated: true },
      ]);
    }),
  );

  it.effect(
    "returns the bearer token when the session check fails, and recovers from a missing address",
    () =>
      Effect.gen(function* () {
        const fetchMock = vi.fn(async () => Promise.reject(new TypeError("Failed to fetch")));
        vi.stubGlobal("fetch", fetchMock);
        let bootstraps: readonly DesktopEnvironmentBootstrap[] = [];
        installDesktopWindow(() => bootstraps);

        // No address yet: the attempt reports it and can be retried.
        const early = yield* Effect.flip(readPinnedPrimaryBearer(MANAGED));
        expect(early).toBeInstanceOf(ConnectionTransientError);
        expect(fetchMock).not.toHaveBeenCalled();

        bootstraps = [PRIMARY_BOOTSTRAP];
        expect(yield* readPinnedPrimaryBearer(MANAGED)).toEqual(
          Option.some("desktop-bearer-token"),
        );
        expect(fetchMock).toHaveBeenCalled();
      }),
  );

  it.effect(
    "aborts a stalled session check after 3 seconds and still returns the bearer token",
    () =>
      Effect.gen(function* () {
        const requestSignal = installStalledSessionFetch();
        const pending = yield* Effect.forkChild(readPinnedPrimaryBearer(MANAGED), {
          startImmediately: true,
        });
        const signal = yield* Effect.promise(() => requestSignal);
        expect(signal.aborted).toBe(false);

        yield* TestClock.adjust(Duration.seconds(3));
        const token = yield* Fiber.join(pending);

        expect(signal.aborted).toBe(true);
        expect(token).toEqual(Option.some("desktop-bearer-token"));
      }),
  );

  it.effect("aborts an in-flight session check when the reconnect fiber is interrupted", () =>
    Effect.gen(function* () {
      const requestSignal = installStalledSessionFetch();
      const pending = yield* Effect.forkChild(readPinnedPrimaryBearer(MANAGED), {
        startImmediately: true,
      });
      const signal = yield* Effect.promise(() => requestSignal);
      expect(signal.aborted).toBe(false);

      yield* Fiber.interrupt(pending);

      expect(signal.aborted).toBe(true);
    }),
  );
});
