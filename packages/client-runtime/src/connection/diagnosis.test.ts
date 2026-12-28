import {
  EnvironmentAuthInvalidError,
  EnvironmentScopeRequiredError,
  EnvironmentInternalError,
} from "@xcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import { presentConnectionDiagnosis } from "./diagnosis.ts";
import { hostedRelayAdmissionBlockedError, mapRemoteEnvironmentError } from "./errors.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  type ConnectionAttemptError,
  type SupervisorConnectionState,
} from "./model.ts";
import { HostedRelayAdmissionRequiredError, RemoteEnvironmentAuthFetchError } from "../rpc/http.ts";

const backoff = (lastFailure: ConnectionAttemptError): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "backoff",
  attempt: 3,
  lastFailure,
  retryAt: Date.UTC(2026, 9, 19, 12, 0, 30),
});

const diagnose = (state: SupervisorConnectionState) =>
  presentConnectionDiagnosis({ hostLabel: "Mac mini", state });

const results = (state: SupervisorConnectionState) =>
  diagnose(state)?.hops.map((hop) => `${hop.hop}:${hop.result}`);

const unreachable = () =>
  mapRemoteEnvironmentError(
    new RemoteEnvironmentAuthFetchError({ message: "Failed to fetch", cause: new TypeError() }),
  );

describe("presentConnectionDiagnosis", () => {
  it("names X Code on the host when a direct route does not answer", () => {
    const diagnosis = diagnose(backoff(unreachable()));
    expect(diagnosis?.headline).toBe("X Code on Mac mini did not answer");
    expect(results(backoff(unreachable()))).toEqual(["device:ok", "server:failed"]);
  });

  it("reports this device as offline before any other hop", () => {
    const state = { ...backoff(unreachable()), network: "offline" as const };
    expect(diagnose(state)?.headline).toBe("This device is offline");
    expect(results(state)?.[0]).toBe("device:failed");
  });

  it("offers to renew relay access when the relay refuses admission", () => {
    const diagnosis = diagnose(
      backoff(hostedRelayAdmissionBlockedError(new HostedRelayAdmissionRequiredError())),
    );
    expect(diagnosis?.action).toBe("renew-relay-access");
    expect(diagnosis?.hops.map((hop) => `${hop.label}:${hop.result}`)).toEqual([
      "This device:ok",
      "Relay:failed",
      "X Code on Mac mini:unchecked",
    ]);
  });

  it("says the host returned an error when it answered with an internal error", () => {
    const failure = mapRemoteEnvironmentError(
      new EnvironmentInternalError({
        code: "internal_error",
        reason: "internal_error",
        traceId: "trace-500",
      }),
    );
    const diagnosis = diagnose(backoff(failure));
    expect(diagnosis?.headline).toBe("X Code on Mac mini returned an error");
    expect(diagnosis?.facts).toContainEqual(["Trace ID", "trace-500"]);
  });

  it("tells a host that refused this device's login to sign in again, not to start X Code", () => {
    const failure = mapRemoteEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: "trace-1",
      }),
    );
    const steps = diagnose(backoff(failure))?.steps.join(" ");
    expect(steps).not.toContain("Make sure X Code is running");
    expect(steps).toMatch(/pair|sign in/i);
  });

  it("shows the attempt only while X Code is reconnecting", () => {
    const state = backoff(unreachable());
    expect(diagnose(state)?.retryAttempt).toBe(3);
    expect(
      diagnose({ ...state, phase: "connecting", attempt: 4, retryAt: null })?.retryAttempt,
    ).toBe(4);
    expect(diagnose({ ...state, phase: "offline", retryAt: null })?.retryAttempt).toBeNull();
  });

  it("explains expired, revoked, missing, and forbidden access instead of generic refusal", () => {
    const expired = diagnose({
      ...backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            credentialFailureReason: "session_expired",
            traceId: "trace-expired",
          }),
        ),
      ),
      phase: "blocked",
      attempt: 1,
      retryAt: null,
    });
    expect(expired?.headline).toBe("This device's session on Mac mini expired");
    expect(expired?.retryAttempt).toBeNull();
    expect(expired?.facts).toContainEqual(["Attempts", "1"]);
    expect(expired?.steps.join(" ")).toContain("session on Mac mini expired");
    expect(expired?.facts).toContainEqual(["Cause", "session_expired"]);

    const revoked = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            credentialFailureReason: "session_revoked",
            traceId: "trace-revoked",
          }),
        ),
      ),
    );
    expect(revoked?.headline).toBe("This device's access to Mac mini was revoked");
    expect(revoked?.steps.join(" ")).toContain("access to Mac mini was revoked");
    expect(revoked?.facts).toContainEqual(["Cause", "session_revoked"]);

    const missing = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "missing_credential",
            traceId: "trace-missing",
          }),
        ),
      ),
    );
    expect(missing?.headline).toBe("X Code on Mac mini did not receive this device's sign-in");
    expect(missing?.steps.join(" ")).toContain("Authorization header");
    expect(missing?.steps.join(" ")).toContain("pair this device again");

    const forbidden = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentScopeRequiredError({
            code: "insufficient_scope",
            requiredScope: "orchestration:read",
            traceId: "trace-scope",
          }),
        ),
      ),
    );
    expect(forbidden?.headline).toBe("This device does not have permission to access Mac mini");
    expect(forbidden?.steps.join(" ")).not.toContain("Make sure X Code is running");
    expect(forbidden?.steps.join(" ")).toContain("permissions");
  });

  it("does not report hops as working when the failure names none", () => {
    const failure = new ConnectionBlockedError({
      reason: "configuration",
      detail: "Connection profile direct-1 is unavailable.",
    });
    expect(results(backoff(failure))).not.toContainEqual(expect.stringMatching(/:ok$/));
  });

  it("says nothing while no attempt has failed", () => {
    expect(diagnose(AVAILABLE_CONNECTION_STATE)).toBeNull();
  });
});
