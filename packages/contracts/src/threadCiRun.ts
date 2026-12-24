import * as Schema from "effect/Schema";

import { IsoDateTime, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** One CI run a thread waits on. It wakes the thread once, when the run finishes. */
export const ThreadCiRunWatch = Schema.Struct({
  id: TrimmedNonEmptyString,
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  /** Absent until a run started by `workflow` on `headSha` shows up on the host. */
  runId: Schema.optional(PositiveInt),
  name: Schema.optional(TrimmedNonEmptyString),
  url: Schema.optional(TrimmedNonEmptyString),
  workflow: Schema.optional(TrimmedNonEmptyString),
  headSha: Schema.optional(TrimmedNonEmptyString),
  startedAt: IsoDateTime,
  /** Runs created earlier are not the one waited for, such as an older run of the same commit. */
  since: IsoDateTime,
});
export type ThreadCiRunWatch = typeof ThreadCiRunWatch.Type;
