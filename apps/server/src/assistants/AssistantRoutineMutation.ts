import type { AssistantGetInput, ScheduledTaskId } from "@xcode/contracts";
import * as Context from "effect/Context";

// Kept separate from the public service so scheduler ownership checks have no layer cycle.
export class AssistantRoutineMutation extends Context.Service<
  AssistantRoutineMutation,
  { readonly scope: AssistantGetInput; readonly taskId: ScheduledTaskId }
>()("xcode/assistants/AssistantRoutineMutation") {}
