import { HarnessDriverKind, HarnessInstanceId } from "@xcode/contracts";
import type { HarnessDriverCreateInput } from "./driver.ts";
export type { HarnessDriverCreateInput as HarnessAdapterDriverCreateInput } from "./driver.ts";
import * as Schema from "effect/Schema";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";

export class HarnessAdapterDriverCreateError extends Schema.TaggedError<HarnessAdapterDriverCreateError>()(
  "HarnessAdapterDriverCreateError",
  {
    driver: HarnessDriverKind,
    instanceId: HarnessInstanceId,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to create orchestration-v2 provider adapter ${this.instanceId} (${this.driver}): ${this.detail}`;
  }
}

export interface HarnessAdapterDriver<Config, R = never> {
  readonly driverKind: HarnessDriverKind;
  readonly configSchema: Schema.Codec<Config, unknown>;
  readonly defaultConfig: () => Config;
  readonly create: (
    input: HarnessDriverCreateInput<Config>,
  ) => Effect.Effect<
    HarnessAdapter.HarnessAdapterV2["Service"],
    HarnessAdapterDriverCreateError,
    R | Scope.Scope
  >;
}

export type AnyHarnessAdapterDriver<R = never> = HarnessAdapterDriver<any, R>;
