import { createSourceControlWorkspaceAtoms } from "@xcode/client-runtime/state/source-control-workspace";

import { connectionAtomRuntime } from "../connection/runtime";

export const sourceControlWorkspaceEnvironment =
  createSourceControlWorkspaceAtoms(connectionAtomRuntime);
