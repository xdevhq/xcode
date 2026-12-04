import { assert, it } from "@effect/vitest";
import {
  NodeId,
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessSetupError,
  HarnessThreadId,
  HarnessTurnId,
  RunId,
  ThreadId,
} from "@xcode/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  knownHarnessFailureMessage,
  makeHarnessFailure,
  makeHarnessFailureTurnItem,
  MAX_HARNESS_FAILURE_MESSAGE_LENGTH,
  ContextHandoffBudgetError,
  ContextHandoffBackgroundWorkError,
} from "./failure.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";

it("redacts credentials and URL secrets from provider failures", () => {
  const failure = makeHarnessFailure({
    message:
      'request failed: Authorization: Bearer bearer-secret https://user:pass@example.test/path?access_token=url-secret#fragment {"token":"json-secret"} api_key=key-secret sk-abcdefghijklmnop',
    code: "harness_rejected",
    class: "harness_error",
  });

  assert.equal(failure.class, "harness_error");
  assert.equal(failure.code, "harness_rejected");
  assert.include(failure.message, "[REDACTED]");
  assert.include(failure.message, "https://example.test/path");
  assert.notInclude(failure.message, "bearer-secret");
  assert.notInclude(failure.message, "user:pass");
  assert.notInclude(failure.message, "url-secret");
  assert.notInclude(failure.message, "json-secret");
  assert.notInclude(failure.message, "key-secret");
  assert.notInclude(failure.message, "sk-abcdefghijklmnop");
});

it("redacts credentials whose key names end in a credential word", () => {
  const failure = makeHarnessFailure({
    code: '{"refresh_token":"code value"}',
    message:
      'oauth refresh failed: client_secret=client-value refresh_token=refresh-value {"client_secret":"json-value"} clientSecret: camel-value X-Auth-Token: header-value max_tokens=4096',
  });

  assert.equal(failure.code, '{"refresh_token":"[REDACTED]"}');
  assert.equal(
    failure.message,
    'oauth refresh failed: client_secret=[REDACTED] refresh_token=[REDACTED] {"client_secret":"[REDACTED]"} clientSecret: [REDACTED] X-Auth-Token: [REDACTED] max_tokens=4096',
  );
});

it("reports an oversized provider request as not retryable instead of the gateway's error page", () => {
  for (const message of [
    "413 <html>\n<head><title>413 Request Entity Too Large</title></head>\n<body>\n<center><h1>413 Request Entity Too Large</h1></center>\n<hr><center>nginx</center>\n</body>\n</html>",
    "unexpected status 413 Payload Too Large: request body exceeds the limit",
    'API Error: 413 {"type":"error","error":{"type":"request_too_large"}}',
  ]) {
    const failure = makeHarnessFailure({ message, class: "harness_error", retryable: true });

    assert.equal(failure.class, "harness_error");
    assert.equal(failure.retryable, false);
    assert.equal(
      failure.message,
      "This thread's request is too large for the provider (HTTP 413), so retrying fails the same way. Start a fresh session with /clear, or continue in a new thread.",
    );
  }
  for (const message of [
    "Request too large for gpt-4o on tokens per min (TPM): Limit 30000, Requested 41300.",
    "Rate limited after 413 requests.",
    "Tool result content too large to return.",
  ]) {
    const failure = makeHarnessFailure({ message, retryable: true });
    assert.equal(failure.message, message);
    assert.equal(failure.retryable, true);
  }
});

it("does not split a surrogate pair at the truncation boundary", () => {
  const failure = makeHarnessFailure({
    message: `${"a".repeat(MAX_HARNESS_FAILURE_MESSAGE_LENGTH - 2)}🚀tail`,
  });

  assert.equal(failure.message.length, MAX_HARNESS_FAILURE_MESSAGE_LENGTH - 1);
  assert.equal(failure.message.at(-1), "…");
  assert.notMatch(failure.message.slice(0, -1), /[\uD800-\uDBFF]$/u);
});

it("does not expose arbitrary cause messages and preserves explicit messages", () => {
  const cause = new Error("Adapter failed", {
    cause: new Error("Session expired. Sign in again."),
  });
  for (const value of [
    cause,
    Cause.fail(cause),
    "Session expired. Sign in again.",
    { message: "Session expired. Sign in again." },
  ]) {
    assert.equal(makeHarnessFailure({ cause: value }).message, "Provider turn failed.");
    assert.equal(
      makeHarnessFailure({ cause: value, message: "Provider connection closed." }).message,
      "Provider connection closed.",
    );
  }
});

it("preserves actionable X Code errors wrapped by turn startup", () => {
  for (const error of [
    new ContextHandoffBudgetError(),
    new ContextHandoffBackgroundWorkError(),
    new HarnessSetupError({
      instanceId: HarnessInstanceId.make("codex"),
      operation: "runtime",
      detail: "Codex 0.144.3 does not work with this X Code release.",
    }),
  ]) {
    const cause = new HarnessAdapter.HarnessAdapterTurnStartError({
      driver: HarnessDriverKind.make("codex"),
      threadId: ThreadId.make("thread:handoff-error"),
      harnessThreadId: HarnessThreadId.make("harness-thread:handoff-error"),
      runId: RunId.make("run:handoff-error"),
      cause: error,
    });
    assert.equal(makeHarnessFailure({ cause: Cause.fail(cause) }).message, error.message);
  }
  const unanswered = {
    _tag: "CodexAppServerUnresponsiveError",
    message: "Codex app-server did not answer turn/start within 2 minutes.",
  };
  assert.equal(
    makeHarnessFailure({
      cause: Cause.fail({ _tag: "HarnessAdapterEventStreamError", cause: unanswered }),
    }).message,
    unanswered.message,
  );
});

it("names how the provider process exited and the stage it failed in, without its output", () => {
  for (const [exit, status] of [
    [{ signal: "SIGILL" }, " after signal SIGILL"],
    [{ code: 134 }, " with code 134"],
    [{}, ""],
    [{ signal: "SIGILL Bearer signal-secret" }, ""],
  ] as const) {
    const sessionOpenFailure = {
      _tag: "HarnessSessionOpenError",
      cause: new HarnessAdapter.HarnessAdapterOpenSessionError({
        driver: HarnessDriverKind.make("antigravity"),
        harnessSessionId: HarnessSessionId.make("harness-session:private-id"),
        cause: {
          _tag: "AcpProcessExitedError",
          ...exit,
          pid: 4242,
          stderr: "*** SIGILL *** token=stderr-secret",
          cause: new Error("Process interrupted with private-detail"),
        },
      }),
    };
    const expected = `The provider session could not be opened: the provider process exited${status}. Check the server logs for the provider's output, then retry the turn.`;
    assert.equal(knownHarnessFailureMessage(sessionOpenFailure), expected);
    assert.equal(makeHarnessFailure({ cause: Cause.fail(sessionOpenFailure) }).message, expected);
  }
  assert.equal(
    makeHarnessFailure({ cause: { _tag: "AcpProcessExitedError", code: 1 } }).message,
    "The provider process exited with code 1. Check the server logs for the provider's output, then retry the turn.",
  );
  const denied = makeHarnessFailure({
    cause: {
      _tag: "CodexAppServerProcessExitedError",
      code: 1,
      stderr: "Error: Operation not permitted (os error 1) at /Users/private/Desktop",
    },
  }).message;
  assert.include(denied, "The provider process exited with code 1. It was denied access");
  assert.include(denied, "Files and Folders");
  assert.notInclude(denied, "/Users/private");
});

it("tells the user to sign in only when an ACP agent answers auth_required", () => {
  const harnessSessionId = HarnessSessionId.make("harness-session:private-id");
  const sessionOpenFailure = (code: number) => ({
    _tag: "HarnessSessionOpenError",
    cause: new HarnessAdapter.HarnessAdapterOpenSessionError({
      driver: HarnessDriverKind.make("acpRegistry"),
      harnessSessionId,
      cause: Cause.fail({ _tag: "AcpRequestError", code, errorMessage: "Private agent text" }),
    }),
  });

  assert.equal(
    makeHarnessFailure({ cause: Cause.fail(sessionOpenFailure(-32000)) }).message,
    "The provider needs you to sign in. Sign in from its provider settings or with its own CLI or app, then retry the turn.",
  );
  assert.isUndefined(knownHarnessFailureMessage(sessionOpenFailure(-32603)));
});

it("keeps unrecognized reasons and provider text out of category messages", () => {
  for (const cause of [
    "Private launch command",
    { _tag: "HarnessAdapterProtocolError", detail: "Pi model 'private-config' is invalid" },
    { _tag: "HarnessAdapterProtocolError", reason: "private-config" },
    { _tag: "HarnessAdapterProtocolError", reason: "constructor" },
    { _tag: "constructor", cause: "private-config" },
    {
      _tag: "CodexAppServerRequestError",
      method: "thread/goal/set",
      message: "thread not found: private-thread",
    },
    {
      _tag: "CodexAppServerRequestError",
      method: "turn/start",
      message: "goal objective must be at most 4000 characters",
    },
    { _tag: "CommandExecutionError", command: "goal", message: "private-goal-output" },
    {
      _tag: "CommandExecutionError",
      command: "review",
      message: "A goal objective is limited to 4000 characters (got 4001).",
    },
  ]) {
    assert.equal(
      makeHarnessFailure({ cause: { _tag: "HarnessAdapterTurnStartError", cause } }).message,
      "The provider could not start this turn. Retry the turn; if it keeps failing, check the provider setup and server logs.",
    );
  }
  assert.equal(
    makeHarnessFailure({
      cause: { _tag: "HarnessAdapterProtocolError", reason: "previous_turn_active" },
    }).message,
    "Provider turn failed.",
  );
});

it("names a managed Codex policy that refuses the thread's access mode", () => {
  const message = makeHarnessFailure({
    cause: {
      _tag: "HarnessAdapterTurnStartError",
      cause: {
        _tag: "CodexAppServerRequestError",
        method: "turn/start",
        code: -32600,
        message:
          "invalid thread settings override: invalid value for `sandbox_mode`: `DangerFullAccess` is not in the allowed set [ReadOnly, WorkspaceWrite] (set by /etc/codex/requirements.toml)",
      },
    },
  }).message;
  assert.notInclude(message, "Retry the turn");
  assert.match(message, /requirements|policy/iu);
});

it("uses the innermost category without carrying an outer reason into it", () => {
  assert.equal(
    makeHarnessFailure({
      cause: {
        _tag: "HarnessAdapterTurnStartError",
        cause: {
          _tag: "HarnessAdapterProtocolError",
          reason: "previous_turn_active",
          cause: Cause.fail({ _tag: "HarnessAdapterOpenSessionError" }),
        },
      },
    }).message,
    "The provider session could not be opened. Check that the provider is installed and signed in, then retry the turn.",
  );
});

it("explains a native thread another client is writing to", () => {
  const inUse = new HarnessAdapter.HarnessAdapterThreadInUseError({
    driver: HarnessDriverKind.make("codex"),
    harnessThreadId: HarnessThreadId.make("harness-thread:in-use"),
    detail: "This conversation is open in another Codex client.",
    cause: new Error("thread harness-thread:in-use already has an active writer"),
  });
  const cause = new HarnessAdapter.HarnessAdapterTurnStartError({
    driver: HarnessDriverKind.make("codex"),
    threadId: ThreadId.make("thread:in-use"),
    harnessThreadId: HarnessThreadId.make("harness-thread:in-use"),
    runId: RunId.make("run:in-use"),
    cause: inUse,
  });
  assert.equal(makeHarnessFailure({ cause: Cause.fail(cause) }).message, inUse.message);
});

it("does not expose defect text nested inside a known error category", () => {
  const failure = makeHarnessFailure({
    cause: {
      _tag: "HarnessAdapterEventStreamError",
      cause: new Error(
        `Session rejected: Bearer nested-secret https://user:pass@example.test/path?token=secret ${"x".repeat(5000)}`,
      ),
    },
  });
  assert.include(failure.message, "provider event stream closed unexpectedly");
  assert.notInclude(failure.message, "Session rejected:");
  assert.notInclude(failure.message, "nested-secret");
  assert.notInclude(failure.message, "user:pass");
  assert.notInclude(failure.message, "token=secret");
  assert.isBelow(failure.message.length, MAX_HARNESS_FAILURE_MESSAGE_LENGTH);
});

it("handles cyclic causes and throwing accessors", () => {
  const cyclic: { message: string; cause?: unknown } = {
    message: "Provider disconnected. Retry the turn.",
  };
  cyclic.cause = cyclic;
  assert.equal(makeHarnessFailure({ cause: cyclic }).message, "Provider turn failed.");
  assert.equal(
    makeHarnessFailure({
      cause: {
        get message() {
          throw new Error("unreadable");
        },
        get cause() {
          throw new Error("unreadable");
        },
      },
    }).message,
    "Provider turn failed.",
  );
});

it("does not serialize arbitrary provider causes", () => {
  const failure = makeHarnessFailure({
    cause: {
      payload: { authorization: "Bearer nested-secret" },
      stack: "private provider stack",
    },
    class: "transport_error",
  });

  assert.deepEqual(failure, {
    class: "transport_error",
    message: "Provider turn failed.",
    code: null,
    retryable: null,
  });
});

it("keeps only trusted Google account verification URLs on provider failures", () => {
  const validUrls = [
    "https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn",
    "https://accounts.google.com/signin/continue?sarp=1&scc=1&plt=fixture",
  ];
  for (const url of validUrls) {
    assert.equal(makeHarnessFailure({ verificationUrl: url }).verificationUrl, url);
  }
  for (const invalid of [
    undefined,
    "",
    "http://accounts.google.com/v3/signin/continue?plt=fixture",
    "https://accounts.google.com/v3/signin/continue?",
    "https://accounts.google.com/logout?continue=https://example.invalid",
    "https://accounts.google.com.example.invalid/v3/signin/continue?plt=fixture",
    "https://accounts.google.com/v3/signin/continue?plt=fixture#frag",
    "https://accounts.google.com/v3/signin/continue?plt=fixture\u0007",
  ]) {
    assert.isUndefined(makeHarnessFailure({ verificationUrl: invalid }).verificationUrl);
  }
});

it.effect("keys terminal failure items by provider turn across retries and fallback paths", () =>
  Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const driver = HarnessDriverKind.make("codex");
    const runId = RunId.make("run:harness-failure-id");
    const base = {
      idAllocator,
      driver,
      threadId: ThreadId.make("thread:harness-failure-id"),
      runId,
      nodeId: NodeId.make("node:harness-failure-id"),
      harnessThreadId: HarnessThreadId.make("harness-thread:harness-failure-id"),
      itemOrdinal: 101,
      failure: makeHarnessFailure({ message: "Provider failed" }),
      occurredAt: DateTime.makeUnsafe("2026-06-22T12:00:00.000Z"),
    } as const;
    const firstTurnId = HarnessTurnId.make("harness-turn:harness-failure-id:first");
    const secondTurnId = HarnessTurnId.make("harness-turn:harness-failure-id:second");

    const firstAttempt = makeHarnessFailureTurnItem({
      ...base,
      harnessTurnId: firstTurnId,
    });
    const retriedAttempt = makeHarnessFailureTurnItem({
      ...base,
      harnessTurnId: secondTurnId,
    });
    const ingestorFallback = makeHarnessFailureTurnItem({
      ...base,
      runId: null,
      nodeId: null,
      harnessTurnId: firstTurnId,
    });

    assert.notEqual(firstAttempt.id, retriedAttempt.id);
    assert.equal(firstAttempt.id, ingestorFallback.id);
    assert.equal(firstAttempt.ordinal, 101);
  }).pipe(Effect.provide(IdAllocator.layer)),
);
