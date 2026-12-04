import { createPluginEnvironmentAtoms } from "@xcode/client-runtime/state/plugins";

import { connectionAtomRuntime } from "../connection/runtime";

export const pluginEnvironment = createPluginEnvironmentAtoms(connectionAtomRuntime);
