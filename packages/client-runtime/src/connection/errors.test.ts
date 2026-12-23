import { EnvironmentAuthInvalidError } from "@xcode/contracts";
import { describe, expect, it } from "@effect/vitest";

import { isHostCredentialRefusal, mapRemoteEnvironmentError } from "./errors.ts";

describe("mapRemoteEnvironmentError", () => {
  it.each([
    {
      reason: "invalid_credential",
      credentialFailureReason: "session_expired",
      failureCause: "session_expired",
      detail: "The environment session has expired.",
    },
    {
      reason: "invalid_credential",
      credentialFailureReason: "session_revoked",
      failureCause: "session_revoked",
      detail: "The environment session was revoked.",
    },
    {
      reason: "missing_credential",
      credentialFailureReason: undefined,
      failureCause: "missing_credential",
      detail: "The environment did not receive credentials for this request.",
    },
  ] as const)(
    "names $failureCause as the host's refusal",
    ({ reason, credentialFailureReason, failureCause, detail }) => {
      const mapped = mapRemoteEnvironmentError(
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason,
          ...(credentialFailureReason === undefined ? {} : { credentialFailureReason }),
          traceId: "trace-refused",
        }),
      );
      expect(mapped).toMatchObject({
        _tag: "ConnectionBlockedError",
        reason: "authentication",
        failureCause,
        detail,
        hop: "server",
        via: "direct",
        traceId: "trace-refused",
      });
      expect(isHostCredentialRefusal(mapped)).toBe(true);
    },
  );
});
