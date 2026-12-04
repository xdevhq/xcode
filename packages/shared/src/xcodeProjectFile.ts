import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { XcodeProjectFile } from "@xcode/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const XcodeProjectFileFromJson = fromLenientJson(XcodeProjectFile);

const decodeXcodeProjectFile = Schema.decodeExit(XcodeProjectFileFromJson);

export function parseXcodeProjectFile(contents: string): XcodeProjectFile | null {
  const decoded = decodeXcodeProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}
