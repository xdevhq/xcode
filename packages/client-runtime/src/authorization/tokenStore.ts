import { EnvironmentId, TrimmedNonEmptyString } from "@xcode/contracts";
import * as Schema from "effect/Schema";

/** Relay access tokens the catalog document still carries; nothing issues or reads them. */
const RemoteDpopEndpoint = Schema.Struct({
  httpBaseUrl: TrimmedNonEmptyString,
  wsBaseUrl: TrimmedNonEmptyString,
  providerKind: Schema.Literals(["manual", "cloudflare_tunnel", "xcode_relay"]),
});

export class RemoteDpopAccessToken extends Schema.Class<RemoteDpopAccessToken>(
  "@xcode/client-runtime/authorization/RemoteDpopAccessToken",
)({
  environmentId: EnvironmentId,
  accountId: Schema.optionalKey(Schema.String),
  label: Schema.String,
  endpoint: RemoteDpopEndpoint,
  accessToken: Schema.String,
  expiresAtEpochMs: Schema.Number,
  dpopThumbprint: Schema.String,
}) {}
