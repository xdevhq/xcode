import { ProjectWorkTaskId, type ProjectWorkTaskRead } from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  boardWorkTasks,
  groupWorkTasks,
  memberActivity,
  missionStage,
  taskMember,
  workActivityLabel,
  workTaskFilterOptions,
  workTaskFlag,
} from "./projectWorkTeam.ts";

describe("memberActivity", () => {
  it("does not mistake an enabled member or a finished run for a running worker", () => {
    expect(memberActivity("active", [{ status: "settled", taskId: "old" }], [], true).state).toBe(
      "available",
    );
    expect(memberActivity("paused", [], [], true).state).toBe("paused");
  });

  it("shows a question only when it belongs to the member's current work", () => {
    const bindings = [
      { status: "running", taskId: "current" },
      { status: "settled", taskId: "old" },
    ];
    expect(memberActivity("active", bindings, ["old"], true).state).toBe("running");
    expect(memberActivity("active", bindings, ["current"], true).state).toBe("waiting");
  });

  it("keeps recovery and stopping visible and never claims availability from incomplete records", () => {
    expect(
      memberActivity("active", [{ status: "quarantined", taskId: "unknown" }], [], true).state,
    ).toBe("recovery");
    expect(
      memberActivity("active", [{ status: "stopping", taskId: "closing" }], [], true).state,
    ).toBe("stopping");
    expect(memberActivity("active", [], [], false).state).toBe("unknown");
    expect(
      memberActivity("active", [{ status: "future-status", taskId: "new" }], [], true).state,
    ).toBe("unknown");
  });
});

const member = (recordId: string, taskId?: string) => ({ recordId, name: recordId, taskId });
const taskId = ProjectWorkTaskId.make("task-1");

describe("taskMember", () => {
  it("prefers the member working the task over the assignee", () => {
    const roster = [member("iris"), member("otto", "task-1")];
    expect(taskMember(roster, { taskId, assignee: { kind: "agent", id: "iris" } })?.recordId).toBe(
      "otto",
    );
  });

  it("finds the assigned member when nobody is working the task", () => {
    const roster = [member("iris"), member("otto", "task-2")];
    expect(taskMember(roster, { taskId, assignee: { kind: "agent", id: "iris" } })?.recordId).toBe(
      "iris",
    );
  });

  it("has no member for an assignee outside the team", () => {
    expect(
      taskMember([member("iris")], { taskId, assignee: { kind: "human", displayName: "Dana" } }),
    ).toBeUndefined();
  });
});

describe("groupWorkTasks", () => {
  const tasks = [
    { id: "a", state: "in-review" },
    { id: "b", state: "in-progress" },
    { id: "c", state: "from-a-newer-server" },
    { id: "d", state: "canceled" },
  ];

  it("groups by what the task needs, with a state it doesn't know waiting in Up next", () => {
    const groups = groupWorkTasks(tasks, null, "all");
    expect(groups.map((group) => [group.id, group.tasks.map((task) => task.id)])).toEqual([
      ["needs-you", ["a"]],
      ["running", ["b"]],
      ["up-next", ["c"]],
      ["done", ["d"]],
    ]);
  });

  it("counts the whole project only while unfiltered, and keeps a counted group with no rows", () => {
    const counts = { blocked: 2, "in-review": 1, completed: 5, total: 9 };
    const all = groupWorkTasks(tasks.slice(0, 1), counts, "all");
    expect(all.map((group) => [group.id, group.count, group.empty])).toEqual([
      ["needs-you", 3, false],
      ["running", 0, true],
      ["up-next", 0, true],
      ["done", 5, false],
    ]);
    expect(groupWorkTasks(tasks.slice(0, 1), counts, "in-review")[0]?.count).toBe(1);
  });
});

describe("boardWorkTasks", () => {
  const tasks = [
    { id: "a", state: "in-review" },
    { id: "b", state: "blocked" },
    { id: "c", state: "from-a-newer-server" },
    { id: "d", state: "ready" },
    { id: "e", state: "completed" },
  ];

  it("lays tasks out by lifecycle, keeping stuck work in Running and unknown states in Backlog", () => {
    const columns = boardWorkTasks(tasks, null, "all");
    expect(columns.map((column) => [column.id, column.tasks.map((task) => task.id)])).toEqual([
      ["backlog", ["c"]],
      ["ready", ["d"]],
      ["running", ["b"]],
      ["review", ["a"]],
      ["done", ["e"]],
    ]);
  });

  it("counts the whole project only while unfiltered", () => {
    const counts = { draft: 2, specified: 1, failed: 1, "in-progress": 3, total: 7 };
    expect(boardWorkTasks([], counts, "all").map((column) => column.count)).toEqual([
      3, 0, 4, 0, 0,
    ]);
    expect(boardWorkTasks([], counts, "draft").map((column) => column.count)).toEqual([
      0, 0, 0, 0, 0,
    ]);
  });
});

describe("workTaskFlag", () => {
  const base = { specRevision: 2 } as const;

  it("puts a failure ahead of anything else the task waits on", () => {
    expect(workTaskFlag({ ...base, state: "in-progress", failureKind: "manual-triage" })).toEqual({
      kind: "failed",
      failureKind: "manual-triage",
    });
    expect(workTaskFlag({ ...base, state: "blocked" })).toEqual({ kind: "blocked" });
    expect(workTaskFlag({ ...base, state: "in-review" })).toEqual({ kind: "needs-review" });
  });

  it("asks for approval only while the current scope is unapproved", () => {
    expect(workTaskFlag({ ...base, state: "specified" })).toEqual({ kind: "needs-approval" });
    const approval = { specRevision: 2 } as unknown as ProjectWorkTaskRead["approval"] & {};
    expect(workTaskFlag({ ...base, state: "specified", approval })).toBeNull();
    expect(workTaskFlag({ ...base, state: "in-progress" })).toBeNull();
  });
});

describe("workTaskFilterOptions", () => {
  it("hides empty states but keeps All and the chosen filter", () => {
    const options = workTaskFilterOptions({ total: 3, blocked: 0, draft: 3, failed: 0 }, "failed");
    expect(options.map((option) => option.state)).toEqual([
      "all",
      "in-progress",
      "in-review",
      "failed",
      "ready",
      "specified",
      "draft",
      "completed",
      "canceled",
    ]);
  });
});

const progress = (counts: Partial<Parameters<typeof missionStage>[0]>) => ({
  draft: 0,
  specified: 0,
  ready: 0,
  "in-progress": 0,
  blocked: 0,
  "in-review": 0,
  completed: 0,
  failed: 0,
  canceled: 0,
  unknown: 0,
  total: 0,
  ...counts,
});

describe("missionStage", () => {
  it("places a mission at its least advanced task and counts blocked work", () => {
    const stage = missionStage(
      progress({ specified: 1, blocked: 1, "in-review": 1, completed: 2, total: 5 }),
    );
    expect(stage).toMatchObject({ current: "plan", done: 2, counted: 5, blocked: 1 });
  });

  it("reaches done when every counted task is complete, ignoring canceled ones", () => {
    expect(missionStage(progress({ completed: 2, canceled: 1, total: 3 }))).toMatchObject({
      current: "done",
      counted: 2,
    });
  });

  it("has no stage without tasks it can place", () => {
    expect(missionStage(progress({ unknown: 2, total: 2 })).current).toBeNull();
    expect(missionStage(progress({})).current).toBeNull();
  });
});

describe("workActivityLabel", () => {
  it("describes task events and hides heartbeats, bookkeeping and unknown kinds", () => {
    expect(workActivityLabel("project-work.task.approved")).toBe("Approved");
    expect(workActivityLabel("project-work.attempt.renewed")).toBeNull();
    expect(workActivityLabel("project-work.foundation.recorded")).toBeNull();
    expect(workActivityLabel("project-work.from-the-future")).toBeNull();
  });
});
