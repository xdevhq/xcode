import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  ForwardCompatibleArray,
  ForwardCompatibleOptional,
  IsoDateTime,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { HarnessDriverKind, HarnessInstanceId } from "./harnessInstance.ts";

export const HarnessSetupInput = Schema.Struct({
  instanceId: HarnessInstanceId,
});
export type HarnessSetupInput = typeof HarnessSetupInput.Type;

const SetupOperationId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
// Environments supply these and clients open them, so a `javascript:` URL would run as the client.
export const SignInUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(16_384),
  Schema.isPattern(/^https?:\/\//i),
);

export const HarnessAuthMethod = Schema.Struct({
  id: SetupOperationId,
  accountEmail: Schema.optional(TrimmedNonEmptyString),
  canRemove: Schema.optionalKey(Schema.Boolean),
  name: TrimmedNonEmptyString,
  description: Schema.NullOr(Schema.String),
  type: Schema.Literals(["agent", "terminal", "credentials"]),
});
export type HarnessAuthMethod = typeof HarnessAuthMethod.Type;

export const HarnessAuthInteraction = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("browser"),
    id: SetupOperationId,
    url: SignInUrl,
    requiresConsent: Schema.Boolean,
    acceptsCallback: Schema.optionalKey(Schema.Boolean),
    // What the user pastes back: the final redirect URL (the default) or a one-time code.
    callbackKind: Schema.optionalKey(Schema.Literals(["url", "code"])),
  }),
  Schema.Struct({
    type: Schema.Literal("deviceCode"),
    id: SetupOperationId,
    url: SignInUrl,
    userCode: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  }),
  Schema.Struct({
    type: Schema.Literal("terminal"),
    id: SetupOperationId,
    output: Schema.String.check(Schema.isMaxLength(16_384)),
    outputOffset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  Schema.Struct({
    type: Schema.Literal("credentials"),
    id: SetupOperationId,
    fields: Schema.Array(
      Schema.Struct({
        name: SetupOperationId,
        label: TrimmedNonEmptyString,
        secret: Schema.Boolean,
      }),
    ).check(Schema.isMaxLength(16)),
  }),
  // The computer has no system keychain, so the harness asks before it saves the login in a file.
  Schema.Struct({
    type: Schema.Literal("plaintextStorage"),
    id: SetupOperationId,
  }),
]);
export type HarnessAuthInteraction = typeof HarnessAuthInteraction.Type;

export const HarnessAuthResponse = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("browser"),
    action: Schema.Literals(["accept", "decline"]),
  }),
  Schema.Struct({
    type: Schema.Literal("terminal"),
    data: Schema.String.check(Schema.isMaxLength(4_096)),
    // `data` holds one byte per UTF-16 code unit, as in `TerminalWriteInput`.
    binary: Schema.optionalKey(Schema.Boolean),
    size: Schema.optionalKey(
      Schema.Struct({
        cols: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
        rows: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })),
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("credentials"),
    values: Schema.Record(SetupOperationId, Schema.String.check(Schema.isMaxLength(16_384))).check(
      Schema.isMaxProperties(16),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("plaintextStorage"),
    allow: Schema.Boolean,
  }),
]);
export type HarnessAuthResponse = typeof HarnessAuthResponse.Type;

export const HarnessAuthStartInput = Schema.Struct({
  instanceId: HarnessInstanceId,
  methodId: Schema.optionalKey(SetupOperationId),
  returnUrl: Schema.optionalKey(Schema.String),
  callbackMode: Schema.optionalKey(Schema.Literals(["server", "client"])),
});
export type HarnessAuthStartInput = typeof HarnessAuthStartInput.Type;

export const HarnessAuthRemoveMethodInput = Schema.Struct({
  instanceId: HarnessInstanceId,
  methodId: SetupOperationId,
});

export const HarnessAuthRespondInput = Schema.Struct({
  instanceId: HarnessInstanceId,
  flowId: SetupOperationId,
  interactionId: SetupOperationId,
  response: HarnessAuthResponse,
});
export type HarnessAuthRespondInput = typeof HarnessAuthRespondInput.Type;

export const HarnessAuthState = Schema.Struct({
  instanceId: HarnessInstanceId,
  phase: Schema.Literals([
    "idle",
    "starting",
    "waiting",
    "verifying",
    "succeeded",
    "failed",
    "cancelled",
  ]),
  flowId: Schema.NullOr(SetupOperationId),
  authorizationUrl: Schema.NullOr(SignInUrl),
  expiresAt: Schema.NullOr(IsoDateTime),
  message: Schema.NullOr(Schema.String),
  // Drop unknown auth methods rather than rejecting the entire state.
  methods: Schema.optionalKey(
    ForwardCompatibleArray(HarnessAuthMethod).check(Schema.isMaxLength(32)),
  ),
  interaction: ForwardCompatibleOptional(Schema.NullOr(HarnessAuthInteraction)),
  credentialOwner: ForwardCompatibleOptional(Schema.Literals(["harness", "xcode"])),
});
export type HarnessAuthState = typeof HarnessAuthState.Type;

export const HarnessAuthCompleteInput = Schema.Struct({
  instanceId: HarnessInstanceId,
  flowId: SetupOperationId,
  callbackUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
});
export type HarnessAuthCompleteInput = typeof HarnessAuthCompleteInput.Type;

export const HarnessAuthCancelInput = Schema.Struct({
  instanceId: HarnessInstanceId,
  flowId: SetupOperationId,
});
export type HarnessAuthCancelInput = typeof HarnessAuthCancelInput.Type;

const ByteCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const HarnessInstallState = Schema.Struct({
  driver: HarnessDriverKind,
  operationId: Schema.NullOr(SetupOperationId),
  phase: Schema.Literals([
    "idle",
    "downloading",
    "extracting",
    "verifying",
    "succeeded",
    "failed",
    "cancelled",
  ]),
  downloadedBytes: ByteCount,
  totalBytes: Schema.NullOr(ByteCount),
  version: Schema.NullOr(TrimmedNonEmptyString),
  installedVersion: Schema.NullOr(TrimmedNonEmptyString),
  executablePath: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  source: Schema.optionalKey(Schema.NullOr(Schema.Literals(["managed", "local"]))),
  canRemove: Schema.Boolean,
  message: Schema.NullOr(Schema.String),
});
export type HarnessInstallState = typeof HarnessInstallState.Type;

export const HarnessInstallCancelInput = Schema.Struct({
  instanceId: HarnessInstanceId,
  operationId: SetupOperationId,
});
export type HarnessInstallCancelInput = typeof HarnessInstallCancelInput.Type;

/** Safe setup failure text. Never include OAuth codes, URLs, or native token data. */
export class HarnessSetupError extends Schema.TaggedError<HarnessSetupError>()(
  "HarnessSetupError",
  {
    instanceId: HarnessInstanceId,
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const ChatGptReconnectProfile = Schema.Struct({
  clientId: Schema.String.check(Schema.isPattern(/^oaiapp_[\w-]+$/u)),
  subject: Schema.optionalKey(Schema.String),
  email: Schema.optionalKey(Schema.NullOr(Schema.String)),
  redirectUri: Schema.optionalKey(
    Schema.String.check(
      Schema.isPattern(/^http:\/\/(?:127\.0\.0\.1|localhost):[1-9]\d{0,4}\/auth\/callback$/u),
    ),
  ),
  connectionLabel: Schema.optionalKey(Schema.String),
  sharingEnabled: Schema.optionalKey(Schema.Boolean),
  idTokenHint: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16_384))),
});
export type ChatGptReconnectProfile = typeof ChatGptReconnectProfile.Type;
export const ChatGptTransferredProfile = Schema.Struct({
  registration: ChatGptReconnectProfile,
  credentials: Schema.Struct({
    clientId: Schema.String,
    accessToken: Schema.NonEmptyString.check(Schema.isMaxLength(16_384)),
    refreshToken: Schema.NullOr(Schema.String.check(Schema.isMaxLength(16_384))),
    idToken: Schema.NonEmptyString.check(Schema.isMaxLength(16_384)),
    issuer: Schema.String,
    expiresAt: Schema.Finite,
    earliestRefreshAt: Schema.NullOr(Schema.Finite),
    scopes: Schema.Array(Schema.String),
    subject: Schema.String,
    email: Schema.NullOr(Schema.String),
  }),
});
export type ChatGptTransferredProfile = typeof ChatGptTransferredProfile.Type;
export const ChatGptReconnectProfileInput = Schema.Struct({
  instanceId: HarnessInstanceId,
  methodId: Schema.String,
});
export const ChatGptImportProfileInput = Schema.Struct({
  instanceId: HarnessInstanceId,
  profile: ChatGptTransferredProfile,
});
export const ChatGptHandoffInput = Schema.Struct({
  instanceId: HarnessInstanceId,
  environmentId: EnvironmentId,
  attemptId: Schema.String.check(Schema.isMaxLength(128)),
  returnUrl: Schema.String.check(Schema.isMaxLength(4_096)),
  profile: Schema.NullOr(ChatGptReconnectProfile),
});
export type ChatGptHandoffInput = typeof ChatGptHandoffInput.Type;
export const ChatGptHandoffState = Schema.Union([
  Schema.Struct({ phase: Schema.Literal("auth"), state: HarnessAuthState }),
  Schema.Struct({ phase: Schema.Literal("finished"), profile: ChatGptTransferredProfile }),
]);
export type ChatGptHandoffState = typeof ChatGptHandoffState.Type;
