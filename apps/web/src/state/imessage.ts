import { createImessageEnvironmentAtoms } from "@xcode/client-runtime/state/imessage";
import { connectionAtomRuntime } from "../connection/runtime";

export const imessageEnvironment = createImessageEnvironmentAtoms(connectionAtomRuntime);
