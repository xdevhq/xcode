import type { ThreadId } from "@xcode/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface EventNdjsonLogger {
  readonly filePath: string;
  readonly write: (event: unknown, threadId: ThreadId | null) => Effect.Effect<void>;
  readonly close: () => Effect.Effect<void>;
}

export class HarnessEventLoggers extends Context.Service<
  HarnessEventLoggers,
  {
    readonly native: EventNdjsonLogger | undefined;
    readonly canonical: EventNdjsonLogger | undefined;
  }
>()("@xcode/harness-core/server/HarnessEventLoggers") {}

export const NoOpHarnessEventLoggers: HarnessEventLoggers["Service"] = {
  native: undefined,
  canonical: undefined,
};
