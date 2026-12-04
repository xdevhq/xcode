import * as Schema from "effect/Schema";

export class HarnessInstanceNotFoundError extends Schema.TaggedError<HarnessInstanceNotFoundError>()(
  "HarnessInstanceNotFoundError",
  {
    instanceId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `No provider instance bound to id '${this.instanceId}'`;
  }
}

export { HarnessDriverError } from "@xcode/harness-core/server/errors";

export class HarnessWorkspaceMissingError extends Schema.TaggedError<HarnessWorkspaceMissingError>()(
  "HarnessWorkspaceMissingError",
  {
    threadId: Schema.String,
    cwd: Schema.String,
  },
) {
  override get message(): string {
    return `This thread's workspace folder no longer exists or is not a directory: ${this.cwd}. Restore the folder at this path before retrying.`;
  }
}
