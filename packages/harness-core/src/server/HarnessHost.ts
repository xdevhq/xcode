import type {
  BackgroundScope,
  ChatAttachment,
  ServerSettings,
  ServerSettingsError,
  ThreadId,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { HarnessCompatibilityLookup } from "./compatibility.ts";
import type { HarnessCredentialError } from "./errors.ts";

export interface HarnessHostPaths {
  readonly cwd: string;
  readonly baseDir: string;
  readonly stateDir: string;
  readonly harnessStatusCacheDir: string;
  /** Where chat attachments are stored; agents that sandbox file reads must be granted it. */
  readonly attachmentsDir: string;
}

export interface HarnessCredentials {
  /** Instances whose bindings are equal share these credentials. */
  readonly binding: { readonly owner: "xcode"; readonly key: string };
  readonly get: Effect.Effect<Option.Option<Uint8Array>, HarnessCredentialError>;
  readonly set: (credentials: Uint8Array) => Effect.Effect<void, HarnessCredentialError>;
  readonly remove: Effect.Effect<void, HarnessCredentialError>;
}

export class HarnessHost extends Context.Service<
  HarnessHost,
  {
    readonly paths: HarnessHostPaths;
    readonly settings: {
      readonly get: Effect.Effect<ServerSettings, ServerSettingsError>;
      /** Runs `use` on a settings snapshot that no settings write can change until it finishes. */
      readonly withSnapshot: <A, E, R>(
        use: (settings: ServerSettings) => Effect.Effect<A, E, R>,
      ) => Effect.Effect<A, E | ServerSettingsError, R>;
      readonly changes: Stream.Stream<ServerSettings>;
      /** Changes buffered from the moment the scoped subscription is acquired. */
      readonly subscribe: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
    };
    readonly shouldRunBackgroundWork: (scope: BackgroundScope) => Effect.Effect<boolean>;
    /** Completes once server startup finishes; first provider checks wait for it. */
    readonly awaitServerReady?: Effect.Effect<void>;
    /** Whether another server is running on this base directory, sharing its tools and caches. */
    readonly isBaseDirShared?: Effect.Effect<boolean>;
    /** Absolute attachment path, or null if the ID does not resolve inside attachmentsDir. */
    readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
    /** Whether the absolute path is a file attached to this thread, or the text taken from one. */
    readonly canReadThreadAttachment?: (
      threadId: ThreadId,
      attachmentPath: string,
    ) => Effect.Effect<boolean>;
    readonly resolveExtractedTextPath?: (path: string) => Effect.Effect<string | undefined>;
    /**
     * Counts a running agent for local server discovery, so listeners carrying its
     * XCODEAPP_THREAD_ID show under its thread. Call the returned function when it stops.
     */
    readonly trackAgent?: () => () => void;
    readonly credentials: (
      namespace: string,
      bindingId: string,
    ) => Effect.Effect<HarnessCredentials>;
    /** A driver declares its minimum version in the policy and asks here, not in a constant. */
    readonly compatibility: HarnessCompatibilityLookup;
  }
>()("@xcode/harness-core/server/HarnessHost") {}
