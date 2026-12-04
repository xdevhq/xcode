import { HarnessDriverKind, HarnessInstanceId } from "@xcode/contracts";
import * as Schema from "effect/Schema";

export class HarnessDriverError extends Schema.TaggedError<HarnessDriverError>()(
  "HarnessDriverError",
  {
    driver: HarnessDriverKind,
    instanceId: HarnessInstanceId,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider driver '${this.driver}' failed to create instance '${this.instanceId}': ${this.detail}`;
  }
}

export class HarnessCredentialError extends Schema.TaggedError<HarnessCredentialError>()(
  "HarnessCredentialError",
  {
    operation: Schema.Literals(["get", "set", "remove"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not ${this.operation} stored provider credentials.`;
  }
}
