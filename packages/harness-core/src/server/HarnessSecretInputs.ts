import type {
  NodeId,
  HarnessSessionId,
  HarnessThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

/** The exact execution a provider's live masked prompt belongs to. */
export interface HarnessSecretInputOwner {
  readonly threadId: ThreadId;
  readonly turnItemId: TurnItemId;
  readonly runId: RunId;
  readonly runAttemptId: RunAttemptId;
  readonly nodeId: NodeId;
  readonly harnessThreadId: HarnessThreadId;
  readonly harnessSessionId: HarnessSessionId;
}

export type HarnessSecretInputAnswer =
  | { readonly type: "save"; readonly secret: Redacted.Redacted<string> }
  | { readonly type: "decline" };

export interface HarnessSecretInputReceiver {
  readonly owner: HarnessSecretInputOwner;
  /** False when the provider prompt already closed, so nothing reached the provider. */
  readonly deliver: (answer: HarnessSecretInputAnswer) => Effect.Effect<boolean>;
}

const key = (threadId: ThreadId, turnItemId: TurnItemId) => `${threadId}\u0000${turnItemId}`;

/**
 * Live, in-memory hand-off from a secret request card to the provider prompt that is
 * waiting for it. Values pass straight to `deliver`; nothing here stores them.
 */
export class HarnessSecretInputs extends Context.Service<
  HarnessSecretInputs,
  {
    readonly register: (receiver: HarnessSecretInputReceiver) => Effect.Effect<void>;
    /** Removes the receiver only if it is still the one registered for its card. */
    readonly unregister: (receiver: HarnessSecretInputReceiver) => Effect.Effect<void>;
    readonly lookup: (
      threadId: ThreadId,
      turnItemId: TurnItemId,
    ) => Effect.Effect<Option.Option<HarnessSecretInputReceiver>>;
    /** One answer per registration: true only for the caller that removed it. */
    readonly claim: (receiver: HarnessSecretInputReceiver) => Effect.Effect<boolean>;
  }
>()("@xcode/harness-core/server/HarnessSecretInputs") {}

const make = Effect.sync(() => {
  const receivers = new Map<string, HarnessSecretInputReceiver>();
  const claim = Effect.fn("HarnessSecretInputs.claim")((receiver: HarnessSecretInputReceiver) =>
    Effect.sync(() => {
      const id = key(receiver.owner.threadId, receiver.owner.turnItemId);
      if (receivers.get(id) !== receiver) return false;
      receivers.delete(id);
      return true;
    }),
  );
  return HarnessSecretInputs.of({
    register: Effect.fn("HarnessSecretInputs.register")((receiver) =>
      Effect.sync(() => {
        receivers.set(key(receiver.owner.threadId, receiver.owner.turnItemId), receiver);
      }),
    ),
    unregister: Effect.fn("HarnessSecretInputs.unregister")((receiver) =>
      Effect.asVoid(claim(receiver)),
    ),
    lookup: Effect.fn("HarnessSecretInputs.lookup")((threadId, turnItemId) =>
      Effect.sync(() => Option.fromNullishOr(receivers.get(key(threadId, turnItemId)))),
    ),
    claim,
  });
});

export const layer = Layer.effect(HarnessSecretInputs, make);
