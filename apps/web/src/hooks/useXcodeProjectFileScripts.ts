import {
  XCODEAPP_PROJECT_FILE_NAME,
  type EnvironmentId,
  type XcodeProjectFile,
  type XcodeProjectFileScript,
} from "@xcode/contracts";
import { parseXcodeProjectFile } from "@xcode/shared/xcodeProjectFile";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<XcodeProjectFileScript> = [];

export interface XcodeProjectFileState {
  status: "loading" | "missing" | "invalid" | "valid";
  file: XcodeProjectFile | null;
  scripts: ReadonlyArray<XcodeProjectFileScript>;
  refresh: () => void;
}

export function useXcodeProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): XcodeProjectFileState {
  const query = useProjectFileQuery(
    environmentId,
    cwd ?? "",
    XCODEAPP_PROJECT_FILE_NAME,
    cwd !== null,
  );
  const contents = query.data && !query.data.truncated ? query.data.contents : null;
  const isPending = query.isPending;
  const refresh = query.refresh;
  if (contents === null) {
    return {
      status: isPending ? "loading" : "missing",
      file: null,
      scripts: NO_SCRIPTS,
      refresh,
    } as const;
  }
  const file = parseXcodeProjectFile(contents);
  if (file === null) {
    return { status: "invalid", file: null, scripts: NO_SCRIPTS, refresh } as const;
  }
  return { status: "valid", file, scripts: file.scripts ?? NO_SCRIPTS, refresh } as const;
}
