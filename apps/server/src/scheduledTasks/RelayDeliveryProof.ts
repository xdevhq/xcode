import type { SelfHostedRelayId } from "@xcode/contracts/selfHostedRelay";
import { SELF_HOSTED_RELAY_HOOK_PROOF_HEADER } from "@xcode/contracts/selfHostedRelayHooks";
import {
  InvalidSelfHostedRelayHookProof,
  type SelfHostedRelayHookVerificationUnavailable,
  verifySelfHostedRelayHookDelivery,
} from "@xcode/shared/selfHostedRelayHookProof";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import type * as Jwk from "effect/jose/Jwk";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

export class SelfHostedRelayHookAuthority extends Context.Reference<{
  readonly relayId: SelfHostedRelayId;
  readonly publicKey: string | Jwk.PublicKey;
} | null>("xcode/scheduledTasks/SelfHostedRelayHookAuthority", { defaultValue: () => null }) {}

export class RelayDeliveryProof extends Context.Service<
  RelayDeliveryProof,
  {
    readonly verifySelfHosted: (input: {
      readonly headers: Readonly<Record<string, string>>;
      readonly hookId: string;
      readonly method: string;
      readonly rawTarget: string;
      readonly body: Uint8Array;
    }) => Effect.Effect<
      {
        readonly relayIssuer: SelfHostedRelayId;
        readonly deliveryId: string;
        readonly receivedAt: string;
        readonly headers: Readonly<Record<string, string>>;
      },
      InvalidSelfHostedRelayHookProof | SelfHostedRelayHookVerificationUnavailable
    >;
  }
>()("xcode/scheduledTasks/RelayDeliveryProof") {}

const make = Effect.gen(function* () {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const signature = yield* Signature.Signature;
  const digest = yield* Digest.Digest;
  const authority = yield* SelfHostedRelayHookAuthority;
  const verifySelfHosted: RelayDeliveryProof["Service"]["verifySelfHosted"] = Effect.fn(
    "webhook.verifySelfHostedRelayDelivery",
  )(function* (input) {
    const token = input.headers[SELF_HOSTED_RELAY_HOOK_PROOF_HEADER];
    if (authority === null || token === undefined) {
      return yield* new InvalidSelfHostedRelayHookProof();
    }
    const environmentId = yield* environment.getEnvironmentId;
    return yield* verifySelfHostedRelayHookDelivery({
      ...input,
      ...authority,
      token,
      environmentId,
    }).pipe(
      Effect.provideService(Signature.Signature, signature),
      Effect.provideService(Digest.Digest, digest),
    );
  });
  return RelayDeliveryProof.of({ verifySelfHosted });
});

export const layer = Layer.effect(RelayDeliveryProof, make);
