import {
  XCODEAPP_PROJECT_FILE_NAME,
  type EnvironmentId,
  type ProjectReadFileResult,
  type XcodeProjectFile,
} from "@xcode/contracts";
import { parseXcodeProjectFile } from "@xcode/shared/xcodeProjectFile";
import { executeAtomQuery } from "@xcode/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";

import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

function toXcodeProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  result: ProjectReadFileResult | null,
): XcodeProjectFile | null {
  const data = resolveProjectFileQueryData(
    environmentId,
    workspaceRoot,
    XCODEAPP_PROJECT_FILE_NAME,
    result,
  );
  if (data === null || data.exists === false || data.truncated) return null;
  return parseXcodeProjectFile(data.contents);
}

export async function readXcodeProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<XcodeProjectFile | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    getProjectFileQueryAtom(environmentId, workspaceRoot, XCODEAPP_PROJECT_FILE_NAME),
    { reportDefect: false, reportFailure: false, signal },
  );
  return toXcodeProjectFile(
    environmentId,
    workspaceRoot,
    result._tag === "Success" ? result.value : null,
  );
}

/** The project's xcode.json from an earlier read, or `undefined` when none has loaded yet. */
export function peekXcodeProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): XcodeProjectFile | null | undefined {
  const result = appAtomRegistry.get(
    getProjectFileQueryAtom(environmentId, workspaceRoot, XCODEAPP_PROJECT_FILE_NAME),
  );
  return AsyncResult.isSuccess(result)
    ? toXcodeProjectFile(environmentId, workspaceRoot, result.value)
    : undefined;
}
