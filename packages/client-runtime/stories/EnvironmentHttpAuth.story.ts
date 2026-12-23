import { describe, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { HttpAuth } = Story;

const CURRENT_ORIGIN = "https://current.example.test";

describe("Spec: HTTP Origin Checks After Failed Environment Requests", () => {
  it.effect("triggers checkHttpOrigin on bearer network error but not on HTTP 500", () => {
    const bearerHost = Story.Host.define("env-http-origin-bearer", {
      label: "Bearer host",
      httpBaseUrl: CURRENT_ORIGIN,
    });

    return Story.make({ name: "http-origin-check-bearer", hosts: [bearerHost] })(
      Story.Client.registerBearer(bearerHost),
      Story.Client.awaitConnected(bearerHost, { minGeneration: 1 }),

      HttpAuth.markDescriptors(bearerHost),
      HttpAuth.respondToSession(bearerHost, 500),
      HttpAuth.fetchSession(bearerHost),
      HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthUndeclaredStatusError" }),
      Story.settle(),
      HttpAuth.expectDescriptorChecks(bearerHost, 0),

      HttpAuth.respondToSession(bearerHost, null),
      Story.Host.configure(bearerHost, "enable httpNetworkError", (h) => {
        h.endpointBehavior().httpNetworkError = true;
      }),
      HttpAuth.fetchSession(bearerHost),
      HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthFetchError" }),
      Story.settle(),
      Story.Host.configure(bearerHost, "disable httpNetworkError", (h) => {
        h.endpointBehavior().httpNetworkError = false;
      }),
      HttpAuth.expectDescriptorChecks(bearerHost, 1),
    );
  });

  it.effect("bounds detached checkHttpOrigin EnvironmentRegistry lease lookups at 5s", () => {
    const bearerHost = Story.Host.define("env-http-detached-lease", {
      label: "Bearer host",
      httpBaseUrl: CURRENT_ORIGIN,
    });

    return Story.make({ name: "http-detached-registry-lease-bound", hosts: [bearerHost] })(
      Story.Client.registerBearer(bearerHost),
      Story.Client.awaitConnected(bearerHost, { minGeneration: 1 }),

      // Control: detached HTTP timeout runs checkHttpOrigin when registry lock releases within 5s.
      HttpAuth.markDescriptors(bearerHost),
      HttpAuth.holdRegistryLock(bearerHost),
      Story.Host.setHttpSilent(bearerHost, true),
      HttpAuth.startFetchSession("detached-control", bearerHost, "detached"),
      Story.advance("1 second"),
      HttpAuth.awaitPending("detached-control"),
      HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthTimeoutError" }),
      Story.Host.setHttpSilent(bearerHost, false),
      HttpAuth.releaseRegistryLock(),
      Story.settle(8),
      HttpAuth.expectDescriptorChecks(bearerHost, 1),

      // Clear the supervisor's 5s HTTP_ORIGIN_CHECK_COOLDOWN_MS before verifying the 5s lease bound.
      Story.advance("6 seconds"),
      Story.settle(4),
      HttpAuth.markDescriptors(bearerHost),
      HttpAuth.holdRegistryLock(bearerHost),
      Story.Host.setHttpSilent(bearerHost, true),
      HttpAuth.startFetchSession("detached-bounded", bearerHost, "detached"),
      Story.advance("1 second"),
      HttpAuth.awaitPending("detached-bounded"),
      HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthTimeoutError" }),
      Story.Host.setHttpSilent(bearerHost, false),
      Story.advance("5 seconds"),
      Story.settle(6),
      HttpAuth.releaseRegistryLock(),
      Story.settle(8),
      HttpAuth.expectDescriptorChecks(bearerHost, 0),
    );
  });
});
