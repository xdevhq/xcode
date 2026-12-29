import {
  HarnessMcpSignInError,
  type HarnessMcpSignInCompleteInput,
  type HarnessMcpSignInCompleteResult,
  type HarnessMcpSignInStartInput,
  type HarnessMcpSignInStartResult,
} from "@xcode/contracts";
import * as McpHarnessSessions from "@xcode/harness-core/server/McpHarnessSessions";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HarnessSessionManager from "../orchestration-v2/HarnessSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";

/**
 * Signs an agent's own MCP server in through the session that reported it needs one. Agents keep
 * the credential themselves, so this never starts a session.
 */
export class McpSignIn extends Context.Service<
  McpSignIn,
  {
    readonly start: (
      input: HarnessMcpSignInStartInput,
    ) => Effect.Effect<HarnessMcpSignInStartResult, HarnessMcpSignInError>;
    readonly complete: (
      input: HarnessMcpSignInCompleteInput,
    ) => Effect.Effect<HarnessMcpSignInCompleteResult, HarnessMcpSignInError>;
  }
>()("xcode/mcpApps/McpSignIn") {}

const isSignInError = Schema.is(HarnessMcpSignInError);
const fail = (server: string, detail: string) => new HarnessMcpSignInError({ server, detail });
const stopped = (server: string) =>
  fail(server, "The agent session has ended. Send a message, then sign in again.");

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const harnessSessions = yield* HarnessSessionManager.HarnessSessionManagerV2;
  const mcpSessions = yield* McpHarnessSessions.McpHarnessSessions;
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);

  const signedIn = Effect.fn("McpSignIn.signedIn")(
    function* ({ server, threadId, harnessThreadId }: HarnessMcpSignInStartInput) {
      yield* mcpSessions.clearStartupFailures(
        ({ name, signIn }) =>
          name === server &&
          signIn?.threadId === threadId &&
          signIn.harnessThreadId === harnessThreadId,
      );
      if (Option.isNone(settings)) return;
      const { dismissedMcpSignIns } = yield* settings.value.getSettings;
      if (dismissedMcpSignIns.includes(server)) {
        yield* settings.value.updateSettings({
          dismissedMcpSignIns: dismissedMcpSignIns.filter((name) => name !== server),
        });
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  const resolve = Effect.fn("McpSignIn.resolve")(function* (input: HarnessMcpSignInStartInput) {
    const projection = yield* threadManagement.getThreadRecords(input.threadId, ["harnessThreads"]);
    const harnessThread = projection.harnessThreads.find(
      (candidate) => candidate.id === input.harnessThreadId,
    );
    if (harnessThread?.harnessSessionId == null) return yield* stopped(input.server);
    const runtime = Option.getOrUndefined(
      yield* harnessSessions.get(harnessThread.harnessSessionId),
    );
    if (runtime === undefined) return yield* stopped(input.server);
    if (runtime.mcpSignIn === undefined) {
      return yield* fail(input.server, "This agent can't sign MCP servers in from X Code.");
    }
    return { harnessThread, mcpSignIn: runtime.mcpSignIn };
  });

  /** Adapter and lookup failures can echo URLs or tokens, so callers see only a generic line. */
  const toSignInError = (input: HarnessMcpSignInStartInput, detail: string) => (cause: unknown) =>
    isSignInError(cause)
      ? Effect.fail(cause)
      : Predicate.isTagged(cause, "HarnessAdapterSessionStoppedError")
        ? Effect.fail(stopped(input.server))
        : Effect.logWarning("mcp-sign-in.failed", {
            threadId: input.threadId,
            server: input.server,
            cause: Predicate.hasProperty(cause, "_tag") ? cause._tag : "unknown",
          }).pipe(Effect.andThen(Effect.fail(fail(input.server, detail))));

  const start = Effect.fn("McpSignIn.start")(
    function* (input: HarnessMcpSignInStartInput) {
      const { harnessThread, mcpSignIn } = yield* resolve(input);
      const { authorizationUrl } = yield* mcpSignIn.start({ harnessThread, server: input.server });
      if (authorizationUrl !== null) return { authorizationUrl, signedInAt: null };
      yield* signedIn(input);
      return { authorizationUrl, signedInAt: DateTime.formatIso(yield* DateTime.now) };
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(toSignInError(input, `Couldn't start the sign-in to ${input.server}.`)),
      ),
  );

  const complete = Effect.fn("McpSignIn.complete")(
    function* (input: HarnessMcpSignInCompleteInput) {
      const { harnessThread, mcpSignIn } = yield* resolve(input);
      yield* mcpSignIn.complete({
        harnessThread,
        server: input.server,
        callbackUrl: input.callbackUrl,
      });
      yield* signedIn(input);
      return { signedInAt: DateTime.formatIso(yield* DateTime.now) };
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(toSignInError(input, `Couldn't finish the sign-in to ${input.server}.`)),
      ),
  );

  return McpSignIn.of({ start, complete });
});

export const layer = Layer.effect(McpSignIn, make);
