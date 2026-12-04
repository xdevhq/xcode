import type {
  ChatGptReconnectProfile,
  ChatGptTransferredProfile,
  HarnessAuthRespondInput,
  HarnessAuthState,
  HarnessSetupError,
} from "@xcode/contracts";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

export interface HarnessAuthController {
  readonly credentialBinding?: { readonly owner: "harness" | "xcode"; readonly key: string };
  readonly reconnectProfile?: (
    methodId: string,
  ) => Effect.Effect<ChatGptReconnectProfile | null, HarnessSetupError>;
  readonly importProfile?: (
    profile: ChatGptTransferredProfile,
    stopSessions: Effect.Effect<void, HarnessSetupError>,
  ) => Effect.Effect<HarnessAuthState, HarnessSetupError>;
  readonly adoptCredentials?: (
    update: Effect.Effect<void, HarnessSetupError>,
    stopSessions: Effect.Effect<void, HarnessSetupError>,
  ) => Effect.Effect<HarnessAuthState, HarnessSetupError>;
  readonly isChangingCredentials?: Effect.Effect<boolean>;
  readonly invalidate?: Effect.Effect<void>;
  readonly refreshMethods?: Effect.Effect<void>;
  readonly removeMethod?: (methodId: string) => Effect.Effect<HarnessAuthState, HarnessSetupError>;
  readonly withAccess?: <A, E, R>(
    task: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | HarnessSetupError, R | Scope.Scope>;
  readonly start: (
    ownerSessionId: string,
    stopSessions?: Effect.Effect<void, HarnessSetupError>,
    methodId?: string,
    returnUrl?: string,
    callbackMode?: "server" | "client",
  ) => Effect.Effect<HarnessAuthState, HarnessSetupError>;
  readonly complete: (
    ownerSessionId: string,
    input: { readonly flowId: string; readonly callbackUrl: string },
  ) => Effect.Effect<HarnessAuthState, HarnessSetupError>;
  readonly cancel: (
    ownerSessionId: string,
    flowId: string,
  ) => Effect.Effect<HarnessAuthState, HarnessSetupError>;
  readonly respond?: (
    ownerSessionId: string,
    input: HarnessAuthRespondInput,
  ) => Effect.Effect<HarnessAuthState, HarnessSetupError>;
  readonly logout: (
    stopSessions: Effect.Effect<void, HarnessSetupError>,
  ) => Effect.Effect<HarnessAuthState, HarnessSetupError>;
  readonly subscribe: (ownerSessionId: string) => Stream.Stream<HarnessAuthState>;
  readonly isLogoutPrompt?: (text: string, hasAttachments: boolean) => boolean;
}
