import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type RuntimeRequestId,
  type ThreadId,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as HarnessSessionManager from "./HarnessSessionManager.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ChannelReplyAttribution } from "./channelReplyAttribution.ts";
import {
  channelRequestPrompt,
  formatChannelRequest,
  parseChannelRequestReply,
} from "./channelRequestPrompt.ts";

export class ChannelThreadReplyError extends Schema.TaggedError<ChannelThreadReplyError>()(
  "ChannelThreadReplyError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not deliver the iMessage reply to its thread.";
  }
}

type ReplyOutcome =
  | "answered"
  | "closed"
  | "invalid"
  | "unresumable"
  | "not_approver"
  | { readonly invalid: string };

export class ChannelThreadReplies extends Context.Service<
  ChannelThreadReplies,
  {
    readonly snapshotRequest: (
      threadId: ThreadId,
    ) => Effect.Effect<RuntimeRequestId | null | undefined, ChannelThreadReplyError>;
    readonly receive: (input: {
      readonly threadId: ThreadId;
      readonly requestId?: RuntimeRequestId | null;
      readonly showsRequest?: boolean;
      readonly canApprove: boolean;
      readonly channel: string;
      readonly incomingMessageId: string;
      readonly sender: { readonly label: string };
      readonly text: string;
    }) => Effect.Effect<ReplyOutcome, ChannelThreadReplyError>;
  }
>()("xcode/orchestration-v2/ChannelThreadReplies") {}

const encodeIdentity = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])),
);
const encoder = new TextEncoder();

const make = Effect.gen(function* () {
  const digest = yield* Digest.Digest;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sessions = yield* HarnessSessionManager.HarnessSessionManagerV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const wrap = (cause: unknown) => new ChannelThreadReplyError({ cause });

  const snapshotRequest = Effect.fn("ChannelThreadReplies.snapshotRequest")(function* (
    threadId: ThreadId,
  ) {
    const { runtimeRequests } = yield* projections
      .getThreadRecords(threadId, ["runtimeRequests"], { runtimeRequestStatuses: ["pending"] })
      .pipe(Effect.mapError(wrap));
    const requests = runtimeRequests.filter(
      (request) => request.kind !== "dynamic_tool_call" && request.kind !== "auth_refresh",
    );
    if (requests.length === 0) return undefined;
    if (requests.length !== 1) return null;
    return requests[0]?.id ?? null;
  });

  const receive = Effect.fn("ChannelThreadReplies.receive")(function* (
    input: Parameters<ChannelThreadReplies["Service"]["receive"]>[0],
  ): Effect.fn.Return<ReplyOutcome, ChannelThreadReplyError> {
    const { threadId, requestId } = input;
    const identity = yield* encodeIdentity([input.channel, input.incomingMessageId]).pipe(
      Effect.mapError(wrap),
    );
    const hash = yield* digest
      .digestHex(Digest.sha256, encoder.encode(identity))
      .pipe(Effect.mapError(wrap));
    const commandId = CommandId.make(`imessage-reply:${hash}`);
    const commandType = requestId === undefined ? "message.dispatch" : "runtime-request.respond";
    const readReceipt = receipts.getByCommandId(commandId).pipe(Effect.mapError(wrap));
    const receipt = yield* readReceipt;
    if (Option.isSome(receipt)) {
      return receipt.value.threadId === threadId &&
        receipt.value.commandType === commandType &&
        receipt.value.status === "accepted"
        ? "answered"
        : "unresumable";
    }

    const thread = yield* projections.getThreadShell(threadId).pipe(Effect.mapError(wrap));
    if (
      thread === null ||
      thread.archivedAt !== null ||
      (requestId !== undefined && thread.settledAt !== null) ||
      thread.handoff?.state === "departing" ||
      thread.handoff?.state === "departed"
    ) {
      return "closed";
    }
    const text = input.text.trim();
    const label = input.sender.label.trim().slice(0, 256);
    if (!text || !label) return "invalid";
    if (requestId === null) return "unresumable";

    let command: OrchestrationV2Command;
    if (requestId === undefined) {
      command = {
        type: "message.dispatch",
        commandId,
        threadId,
        messageId: MessageId.make(`imessage-reply:${hash}`),
        text,
        attachments: [],
        createdBy: "user",
        creationSource: "server",
        dispatchMode: { type: "queue_after_active" },
      };
    } else {
      const { request, item, session } = yield* projections
        .getRuntimeResponseContext(threadId, requestId)
        .pipe(Effect.mapError(wrap));
      if (request?.status !== "pending") return "closed";
      const prompt = channelRequestPrompt(request, item);
      if (
        prompt === null ||
        (request.responseCapability.type === "live" && session === undefined) ||
        // An agent's own message can be sent beside an approval the reader never saw.
        (prompt.kind === "approval" && input.showsRequest !== true)
      ) {
        return "unresumable";
      }
      if (prompt.kind === "approval" && !input.canApprove) return "not_approver";
      if (request.responseCapability.type === "live") {
        const runningSession = yield* sessions
          .get(request.responseCapability.harnessSessionId)
          .pipe(Effect.mapError(wrap));
        if (Option.isNone(runningSession)) return "unresumable";
      }
      const answer = parseChannelRequestReply(prompt, text);
      if (answer === undefined) return { invalid: formatChannelRequest(prompt) };
      command = {
        type: "runtime-request.respond",
        commandId,
        threadId,
        requestId,
        ...answer,
        createdBy: "user",
        creationSource: "server",
      };
    }
    const result = yield* Effect.result(
      orchestrator.dispatch(command).pipe(
        Effect.provideService(ChannelReplyAttribution, {
          commandId,
          sender: { kind: "imessage", label },
        }),
      ),
    );
    if (Result.isSuccess(result)) return "answered";
    const after = yield* readReceipt;
    if (
      Option.isSome(after) &&
      after.value.status === "accepted" &&
      after.value.threadId === threadId &&
      after.value.commandType === commandType
    )
      return "answered";
    const currentThread = yield* projections.getThreadShell(threadId).pipe(Effect.mapError(wrap));
    if (
      currentThread === null ||
      currentThread.archivedAt !== null ||
      (requestId !== undefined && currentThread.settledAt !== null)
    )
      return "closed";
    if (requestId !== undefined) {
      const current = yield* projections
        .getRuntimeRequest(threadId, requestId)
        .pipe(Effect.mapError(wrap));
      if (current?.status !== "pending") return "closed";
    }
    if (
      Option.isSome(after) ||
      result.failure._tag === "OrchestratorThreadMovedError" ||
      result.failure._tag === "OrchestratorSubagentThreadReadOnlyError" ||
      (result.failure._tag === "OrchestratorDispatchError" &&
        typeof result.failure.cause === "string")
    ) {
      return "unresumable";
    }
    return yield* wrap(result.failure);
  });

  return ChannelThreadReplies.of({ snapshotRequest, receive });
});

export const layer = Layer.effect(ChannelThreadReplies, make).pipe(
  Layer.provide(Digest.layerWebCrypto),
);
