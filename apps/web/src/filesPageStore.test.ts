import { EnvironmentId, ProjectId } from "@xcode/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { filesPageProjectKey, useFilesPageStore } from "./filesPageStore";

const project = { environmentId: EnvironmentId.make("env-1"), projectId: ProjectId.make("p-1") };
const read = () => useFilesPageStore.getState().projects[filesPageProjectKey(project)];

describe("filesPageStore", () => {
  beforeEach(() => {
    useFilesPageStore.setState({ projects: {}, selected: null });
  });

  it("replaces the preview tab on each single click and keeps it on request", () => {
    const store = useFilesPageStore.getState();
    store.openFile(project, "a.ts", { preview: true });
    store.openFile(project, "b.ts", { preview: true });
    expect(read()).toEqual({ tabs: [], previewPath: "b.ts", activePath: "b.ts" });
    store.keepTab(project, "b.ts");
    expect(read()?.tabs.map((tab) => tab.path)).toEqual(["b.ts"]);
    expect(read()?.previewPath).toBeNull();
  });

  it("focuses the right neighbour when the active tab closes", () => {
    const store = useFilesPageStore.getState();
    for (const path of ["a.ts", "b.ts", "c.ts"]) store.openFile(project, path);
    store.activate(project, "b.ts");
    store.closeTab(project, "b.ts");
    expect(read()?.activePath).toBe("c.ts");
  });

  it("keeps pinned tabs first and through close others", () => {
    const store = useFilesPageStore.getState();
    for (const path of ["a.ts", "b.ts", "c.ts"]) store.openFile(project, path);
    store.togglePinned(project, "c.ts");
    expect(read()?.tabs.map((tab) => tab.path)).toEqual(["c.ts", "a.ts", "b.ts"]);
    store.closeOtherTabs(project, "a.ts");
    expect(read()?.tabs.map((tab) => tab.path)).toEqual(["c.ts", "a.ts"]);
  });

  it("follows a renamed folder and drops tabs under a trashed one", () => {
    const store = useFilesPageStore.getState();
    store.openFile(project, "src/a.ts");
    store.openFile(project, "src/lib/b.ts");
    store.openFile(project, "srcx/c.ts");
    store.renamePath(project, "src", "app");
    expect(read()?.tabs.map((tab) => tab.path)).toEqual(["app/a.ts", "app/lib/b.ts", "srcx/c.ts"]);
    store.removePath(project, "app/lib");
    expect(read()?.tabs.map((tab) => tab.path)).toEqual(["app/a.ts", "srcx/c.ts"]);
  });
});
