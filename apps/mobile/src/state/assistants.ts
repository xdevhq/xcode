import { createAssistantsEnvironmentAtoms } from "@xcode/client-runtime/state/assistants";

import { connectionAtomRuntime } from "../connection/runtime";

export const assistantsEnvironment = createAssistantsEnvironmentAtoms(connectionAtomRuntime);
