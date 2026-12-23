import {
  CommandId,
  ProjectId,
  ProjectTeamRecord,
  ProjectWorkCriterion,
  ProjectWorkEvidence,
  ProjectWorkRelationship,
  ProjectWorkTaskId,
} from "@xcode/contracts";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import {
  applyProjectWorkEvents,
  decideProjectWorkCommand,
  emptyProjectWorkReducerState,
  type ProjectWorkReducerState,
} from "./ProjectWorkDecider.ts";
import { cyclicTasks, projectWorkInsight } from "./ProjectWorkInsights.ts";

const decodeRecord = Schema.decodeUnknownSync(ProjectTeamRecord);
const decodeCriterion = Schema.decodeUnknownSync(ProjectWorkCriterion);
const decodeEvidence = Schema.decodeUnknownSync(ProjectWorkEvidence);
const decodeRelationship = Schema.decodeUnknownSync(ProjectWorkRelationship);
const at = "2026-01-01T00:00:00.000Z";
const now = Date.parse("2026-01-10T00:00:00.000Z");
const projectId = ProjectId.make("insights");

const withTasks = (tasks: ReadonlyArray<{ id: string; state: string }>) => {
  let state: ProjectWorkReducerState = emptyProjectWorkReducerState(projectId);
  for (const task of tasks)
    state = applyProjectWorkEvents(
      state,
      decideProjectWorkCommand(state, {
        type: "project-work.task.create",
        commandId: CommandId.make(`create-${task.id}`),
        projectId,
        taskId: ProjectWorkTaskId.make(task.id),
        title: `Task ${task.id}`,
        createdAt: at,
      }),
    );
  const states = new Map(tasks.map((task) => [task.id, task.state]));
  state.tasks = state.tasks.map((task) => ({
    ...task,
    state: states.get(task.taskId) as typeof task.state,
  }));
  return state;
};

const relationship = (from: string, to: string, kind: string) =>
  decodeRelationship({
    relationshipId: `${from}-${kind}-${to}`,
    projectId,
    fromTaskId: from,
    toTaskId: to,
    kind,
    revision: 0,
    createdAt: at,
  });

const mission = (recordId: string, status: string, requiredTaskIds: ReadonlyArray<string>) =>
  decodeRecord({
    projectId,
    recordId,
    revision: 0,
    generation: 0,
    updatedAt: at,
    kind: "mission",
    status,
    title: `Mission ${recordId}`,
    objective: "PRIVATE-OBJECTIVE ".repeat(40),
    requiredTaskIds,
  });

it("finds tasks on dependency cycles, including both relationship directions", () => {
  const edges = new Map([
    ["a", new Set(["b"])],
    ["b", new Set(["c"])],
    ["c", new Set(["a"])],
    ["d", new Set(["a"])],
    ["e", new Set(["e"])],
  ]);
  expect([...cyclicTasks(edges)].toSorted()).toEqual(["a", "b", "c", "e"]);
});

it("traces criteria and evidence and counts gaps across the whole project", () => {
  const state = withTasks([
    { id: "done", state: "completed" },
    { id: "proved", state: "completed" },
    { id: "draft", state: "draft" },
    { id: "gone", state: "canceled" },
  ]);
  state.criteria = [
    decodeCriterion({
      criterionId: "c1",
      taskId: "done",
      description: "Works",
      required: true,
      status: "unsatisfied",
      satisfiedByEvidenceIds: [],
      revision: 0,
      updatedAt: at,
    }),
  ];
  state.evidence = [
    decodeEvidence({
      evidenceId: "e1",
      taskId: "proved",
      kind: "test",
      summary: "Passes",
      recordedAt: at,
      revision: 0,
    }),
  ];
  const trace = projectWorkInsight(
    state,
    { view: "trace", offset: 0, limit: 1, gapsOnly: false },
    now,
  );
  if (!("gaps" in trace)) throw new Error("Expected trace");
  expect(trace.gaps).toEqual({ tasks: 3, unspecified: 3, unapproved: 0, unmet: 1, unverified: 1 });
  expect(trace.rows).toHaveLength(1);
  expect(trace.hasMore).toBe(true);
  const proved = projectWorkInsight(
    state,
    { view: "trace", offset: 0, limit: 10, gapsOnly: false },
    now,
  );
  if (!("rows" in proved)) throw new Error("Expected trace");
  expect(proved.rows.find((row) => row.taskId === "proved")).toMatchObject({
    evidence: 1,
    tests: 1,
  });
  expect(proved.rows.find((row) => row.taskId === "done")).toMatchObject({
    criteria: { total: 1, required: 1, met: 0, waived: 0 },
  });
});

it("scores deterministic checks and names the affected tasks", () => {
  const state = withTasks([
    { id: "a", state: "ready" },
    { id: "b", state: "ready" },
    { id: "f", state: "failed" },
    { id: "ok", state: "ready" },
  ]);
  state.relationships = [relationship("a", "b", "depends-on"), relationship("a", "b", "blocks")];
  const health = projectWorkInsight(state, { view: "health" }, now);
  if (!("score" in health)) throw new Error("Expected health");
  const byCheck = new Map(health.checks.map((check) => [check.check, check]));
  expect(byCheck.get("dependency-cycle")).toMatchObject({ count: 2, applicable: 2 });
  expect(byCheck.get("failed")?.tasks).toEqual([{ taskId: "f", title: "Task f" }]);
  expect(health.checks[0]?.severity).toBe("high");
  expect(health.score).toBeGreaterThan(0);
  expect(health.score).toBeLessThan(100);
  expect(projectWorkInsight(withTasks([]), { view: "health" }, now)).toMatchObject({ score: 100 });
});

it("graphs linked work only and bounds roadmap text", () => {
  const state = withTasks([
    { id: "a", state: "ready" },
    { id: "b", state: "ready" },
    { id: "alone", state: "ready" },
  ]);
  state.relationships = [relationship("a", "b", "depends-on")];
  state.foundationRecords = [mission("m", "active", ["a", "missing"])];
  const graph = projectWorkInsight(state, { view: "graph" }, now);
  if (!("nodes" in graph)) throw new Error("Expected graph");
  expect(graph.nodes.map((node) => node.id)).toEqual(["mission:m", "task:a", "task:b"]);
  expect(graph.edges).toHaveLength(2);
  expect(graph.hidden).toBe(1);

  const roadmap = projectWorkInsight(state, { view: "roadmap" }, now);
  if (!("missions" in roadmap) || !("unplanned" in roadmap)) throw new Error("Expected roadmap");
  expect(roadmap.missions[0]?.objective.length).toBeLessThanOrEqual(240);
  expect(roadmap.missions[0]?.progress).toMatchObject({ total: 2, ready: 1, unknown: 1 });
  expect(roadmap.unplanned.total).toBe(2);
});

it("scores each mission over its own tasks", () => {
  const state = withTasks([
    { id: "bad", state: "failed" },
    { id: "good", state: "ready" },
  ]);
  state.foundationRecords = [
    mission("broken", "active", ["bad"]),
    mission("fine", "active", ["good"]),
    mission("shipped", "completed", ["good"]),
  ];
  const health = projectWorkInsight(state, { view: "health" }, now);
  if (!("score" in health)) throw new Error("Expected health");
  const scores = new Map(health.missions.map((m) => [m.recordId, m.score]));
  expect(scores.get("fine")).toBe(100);
  expect(scores.get("broken")).toBeLessThan(100);
  expect(scores.has("shipped")).toBe(false);
});

it("dates missions from their tasks and links missions through task prerequisites", () => {
  const state = withTasks([
    { id: "schema", state: "completed" },
    { id: "ui", state: "ready" },
  ]);
  state.tasks = state.tasks.map((task) =>
    task.taskId === "schema" ? { ...task, completedAt: "2026-01-04T00:00:00.000Z" } : task,
  );
  state.relationships = [relationship("ui", "schema", "depends-on")];
  state.foundationRecords = [
    mission("backend", "completed", ["schema"]),
    mission("frontend", "draft", ["ui"]),
  ];
  const roadmap = projectWorkInsight(state, { view: "roadmap" }, now);
  if (!("unplanned" in roadmap)) throw new Error("Expected roadmap");
  const byId = new Map(roadmap.missions.map((m) => [m.recordId, m]));
  expect(byId.get("backend")).toMatchObject({
    plannedAt: at,
    finishedAt: "2026-01-04T00:00:00.000Z",
    dependsOn: [],
  });
  expect(byId.get("frontend")).toMatchObject({ plannedAt: at, dependsOn: ["backend"] });
  expect(byId.get("frontend")?.finishedAt).toBeUndefined();
});
