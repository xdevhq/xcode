import { ProjectAgentChangesThread, RunId, ThreadId } from "@xcode/contracts";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { agentRowBadges, gitFilesForWorkspace, workspaceRelativePath } from "./filesPageChanges";

const thread = (
  title: string,
  paths: ReadonlyArray<string>,
  editingPaths: ReadonlyArray<string> = [],
): ProjectAgentChangesThread => ({
  threadId: ThreadId.make(`thread-${title}`),
  title,
  running: editingPaths.length > 0,
  updatedAt: "2026-12-04T00:00:00.000Z",
  files: paths.map((path) => ({
    path,
    kind: "modified",
    additions: 1,
    deletions: 0,
    runs: [{ runId: RunId.make("run-1"), ordinal: 1 }],
  })),
  editingPaths,
  filesTruncated: false,
});

describe("workspaceRelativePath", () => {
  it("strips the project folder's place inside the repository", () => {
    expect(workspaceRelativePath("/repo", "/repo/apps/web", "apps/web/src/a.ts")).toBe("src/a.ts");
    expect(workspaceRelativePath("/repo", "/repo/apps/web", "apps/server/b.ts")).toBeNull();
    expect(workspaceRelativePath("/repo/", "/repo", "a.ts")).toBe("a.ts");
  });
});

describe("gitFilesForWorkspace", () => {
  it("shows conflicts as modified and assumes modified for older servers", () => {
    const files = gitFilesForWorkspace(
      [
        { path: "a.ts", insertions: 1, deletions: 0, status: "conflicted" },
        { path: "b.ts", insertions: 0, deletions: 2 },
      ],
      "/repo",
      "/repo",
    );
    expect(files.map((file) => file.status)).toEqual(["modified", "modified"]);
  });
});

describe("agentRowBadges", () => {
  it("counts threads per file and marks files being edited now", () => {
    const badges = agentRowBadges(
      [thread("One", ["a.ts", "b.ts"], ["b.ts"]), thread("Two", ["a.ts"])],
      mSource,
    );
    expect(badges.get("a.ts")?.text).toBe("2 agents");
    expect(badges.get("a.ts")?.title).toBe("Changed by One, Two");
    expect(badges.get("b.ts")?.text).toBe("editing");
  });
});
