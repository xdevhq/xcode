import {
  ProjectId,
  ProjectWorkGraphRead,
  ProjectWorkHealthRead,
  ProjectWorkRoadmapRead,
  ProjectWorkTraceRead,
  type ProjectTeamRecord,
  type ProjectWorkGraphEdge,
  type ProjectWorkGraphNode,
  type ProjectWorkHealthCheck,
  type ProjectWorkTask,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type { ProjectWorkReducerState } from "./ProjectWorkDecider.ts";

const caption = (text: string) => text.slice(0, 240);
const DAY_MS = 86_400_000;

export const countTaskStates = (states: ReadonlyArray<string | undefined>) => {
  const counts = {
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
    total: states.length,
  };
  for (const taskState of states) {
    if (
      taskState !== undefined &&
      taskState !== "unknown" &&
      taskState !== "total" &&
      taskState in counts
    )
      counts[taskState as keyof typeof counts]++;
    else counts.unknown++;
  }
  return counts;
};

type Mission = Extract<ProjectTeamRecord, { kind: "mission" }>;
const liveMissions = (state: ProjectWorkReducerState) =>
  (state.foundationRecords ?? [])
    .filter((r): r is Mission => r.kind === "mission" && r.status !== "canceled")
    .toSorted(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.recordId.localeCompare(b.recordId),
    );

const missionByTask = (missions: ReadonlyArray<Mission>) => {
  const byTask = new Map<string, Mission>();
  for (const mission of missions)
    for (const taskId of mission.requiredTaskIds)
      if (!byTask.has(taskId)) byTask.set(taskId, mission);
  return byTask;
};

const groupBy = <T>(items: ReadonlyArray<T>, key: (item: T) => string | undefined) => {
  const groups = new Map<string, Array<T>>();
  for (const item of items) {
    const k = key(item);
    if (k === undefined) continue;
    const group = groups.get(k);
    if (group === undefined) groups.set(k, [item]);
    else group.push(item);
  }
  return groups;
};

const approved = (task: ProjectWorkTask) =>
  task.approval !== undefined && task.approval.specRevision === task.specRevision;

const finished = (task: ProjectWorkTask) =>
  task.state === "in-review" || task.state === "completed";

const projectWorkTrace = (
  state: ProjectWorkReducerState,
  page: { readonly offset: number; readonly limit: number; readonly gapsOnly: boolean },
): ProjectWorkTraceRead => {
  const missions = liveMissions(state);
  const mission = missionByTask(missions);
  const criteria = groupBy(state.criteria, (c) => c.taskId);
  const evidence = groupBy(state.evidence, (e) => e.taskId);
  const attempts = groupBy(state.attempts, (a) => a.taskId);
  const rows = state.tasks
    .filter((task) => task.state !== "canceled")
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.taskId.localeCompare(b.taskId))
    .map((task) => {
      const taskCriteria = criteria.get(task.taskId) ?? [];
      const required = taskCriteria.filter((c) => c.required);
      const taskEvidence = evidence.get(task.taskId) ?? [];
      const taskAttempts = attempts.get(task.taskId) ?? [];
      const owner = mission.get(task.taskId);
      return {
        taskId: task.taskId,
        title: caption(task.title),
        state: task.state,
        ...(owner === undefined ? {} : { missionId: owner.recordId }),
        specified: task.specification !== undefined,
        approved: approved(task),
        criteria: {
          total: taskCriteria.length,
          required: required.length,
          met: taskCriteria.filter((c) => c.status === "satisfied").length,
          waived: taskCriteria.filter((c) => c.status === "waived").length,
        },
        evidence: taskEvidence.length,
        tests: taskEvidence.filter((e) => e.kind === "test").length,
        reviews: taskEvidence.filter((e) => e.kind === "review").length,
        attempts: taskAttempts.length,
        failedAttempts: taskAttempts.filter((a) => a.state === "failed").length,
        updatedAt: task.updatedAt,
        unmet:
          finished(task) && required.some((c) => c.status !== "satisfied" && c.status !== "waived"),
      };
    });
  const unspecified = rows.filter((row) => !row.specified);
  const unapproved = rows.filter((row) => row.specified && !row.approved);
  const unmet = rows.filter((row) => row.unmet);
  const unverified = rows.filter(
    (row) => (row.state === "in-review" || row.state === "completed") && row.evidence === 0,
  );
  const gapped = new Set([...unspecified, ...unapproved, ...unmet, ...unverified]);
  const listed = page.gapsOnly ? rows.filter((row) => gapped.has(row)) : rows;
  const slice = listed.slice(page.offset, page.offset + page.limit);
  const missionIds = new Set(slice.flatMap((row) => row.missionId ?? []));
  return {
    projectId: ProjectId.make(state.projectId),
    revision: state.revision,
    gaps: {
      tasks: rows.length,
      unspecified: unspecified.length,
      unapproved: unapproved.length,
      unmet: unmet.length,
      unverified: unverified.length,
    },
    missions: missions
      .filter((m) => missionIds.has(m.recordId))
      .map((m) => ({ recordId: m.recordId, title: caption(m.title) })),
    rows: slice.map(({ unmet: _unmet, ...row }) => row),
    offset: page.offset,
    hasMore: listed.length > page.offset + page.limit,
  };
};

/** Each task's prerequisites: `a depends-on b` and `b blocks a` both make b a prerequisite of a. */
const prerequisites = (state: ProjectWorkReducerState) => {
  const edges = new Map<string, Set<string>>();
  const add = (task: string, prerequisite: string) => {
    const set = edges.get(task);
    if (set === undefined) edges.set(task, new Set([prerequisite]));
    else set.add(prerequisite);
  };
  for (const r of state.relationships) {
    if (r.kind === "depends-on") add(r.fromTaskId, r.toTaskId);
    else if (r.kind === "blocks") add(r.toTaskId, r.fromTaskId);
  }
  return edges;
};

/** Tasks on a dependency cycle (Tarjan SCC, iterative so deep chains cannot overflow the stack). */
export const cyclicTasks = (edges: ReadonlyMap<string, ReadonlySet<string>>) => {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: Array<string> = [];
  const cyclic = new Set<string>();
  let next = 0;
  for (const root of edges.keys()) {
    if (index.has(root)) continue;
    const work: Array<{ node: string; children: Array<string>; i: number }> = [];
    const open = (node: string) => {
      index.set(node, next);
      low.set(node, next);
      next++;
      stack.push(node);
      onStack.add(node);
      work.push({ node, children: [...(edges.get(node) ?? [])], i: 0 });
    };
    open(root);
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      if (frame.i < frame.children.length) {
        const child = frame.children[frame.i++]!;
        if (!index.has(child)) open(child);
        else if (onStack.has(child))
          low.set(frame.node, Math.min(low.get(frame.node)!, index.get(child)!));
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent !== undefined)
        low.set(parent.node, Math.min(low.get(parent.node)!, low.get(frame.node)!));
      if (low.get(frame.node) !== index.get(frame.node)) continue;
      const component: Array<string> = [];
      let member: string;
      do {
        member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
      } while (member !== frame.node);
      if (component.length > 1 || edges.get(frame.node)?.has(frame.node))
        for (const task of component) cyclic.add(task);
    }
  }
  return cyclic;
};

const SEVERITY_WEIGHT: Record<string, number> = { high: 3, medium: 2, low: 1 };
const SEVERITY_ORDER = ["high", "medium", "low"];

const healthChecks = (
  state: ProjectWorkReducerState,
  nowMs: number,
  scope: ReadonlyArray<ProjectWorkTask>,
  missions: ReadonlyArray<Mission>,
) => {
  const live = scope.filter((task) => task.state !== "canceled");
  const open = live.filter((task) => task.state !== "completed");
  const byId = new Map(state.tasks.map((task) => [task.taskId as string, task]));
  const criteria = groupBy(state.criteria, (c) => c.taskId);
  const evidence = groupBy(state.evidence, (e) => e.taskId);
  const graph = prerequisites(state);
  const cycle = cyclicTasks(graph);
  const planned = missionByTask(missions);
  const olderThan = (task: ProjectWorkTask, days: number) =>
    nowMs - Date.parse(task.updatedAt) > days * DAY_MS;
  const withDependencies = live.filter((task) => graph.has(task.taskId));
  const completed = live.filter((task) => task.state === "completed");
  const started = live.filter(
    (task) => task.specification !== undefined && task.state !== "specified",
  );
  const check = (
    id: string,
    severity: string,
    applicable: ReadonlyArray<ProjectWorkTask>,
    matches: (task: ProjectWorkTask) => boolean,
  ) => {
    const hits = applicable.filter(matches);
    return {
      check: id,
      severity,
      count: hits.length,
      applicable: applicable.length,
      tasks: hits.slice(0, 8).map((task) => ({ taskId: task.taskId, title: caption(task.title) })),
    } satisfies ProjectWorkHealthCheck;
  };
  return [
    check("dependency-cycle", "high", withDependencies, (task) => cycle.has(task.taskId)),
    check("failed", "high", live, (task) => task.state === "failed"),
    check("unverified-completion", "high", completed, (task) => {
      const unmet = (criteria.get(task.taskId) ?? []).some(
        (c) => c.required && c.status !== "satisfied" && c.status !== "waived",
      );
      return unmet || (evidence.get(task.taskId) ?? []).length === 0;
    }),
    check("blocked", "medium", open, (task) => task.state === "blocked"),
    check("dangling-dependency", "medium", withDependencies, (task) =>
      [...(graph.get(task.taskId) ?? [])].some((id) => byId.get(id)?.state === "canceled"),
    ),
    check(
      "stale-in-progress",
      "medium",
      open,
      (task) => task.state === "in-progress" && olderThan(task, 3),
    ),
    check(
      "review-backlog",
      "low",
      open,
      (task) => task.state === "in-review" && olderThan(task, 2),
    ),
    check("unapproved", "low", started, (task) => !approved(task)),
    check(
      "unplanned",
      "low",
      missions.length === 0 ? [] : open,
      (task) => !planned.has(task.taskId),
    ),
  ];
};

const healthScore = (checks: ReadonlyArray<ProjectWorkHealthCheck>) => {
  let weight = 0;
  let penalty = 0;
  for (const c of checks) {
    if (c.applicable === 0) continue;
    const w = SEVERITY_WEIGHT[c.severity] ?? 1;
    weight += w;
    penalty += w * Math.min(1, c.count / c.applicable);
  }
  return weight === 0 ? 100 : Math.round(100 * (1 - penalty / weight));
};

const HEALTH_MISSIONS = 8;

const projectWorkHealth = (
  state: ProjectWorkReducerState,
  nowMs: number,
): ProjectWorkHealthRead => {
  const missions = liveMissions(state);
  const checks = healthChecks(state, nowMs, state.tasks, missions).toSorted(
    (a, b) =>
      Number(b.count > 0) - Number(a.count > 0) ||
      SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity),
  );
  const byId = new Map(state.tasks.map((task) => [task.taskId as string, task]));
  return {
    projectId: ProjectId.make(state.projectId),
    revision: state.revision,
    score: healthScore(checks),
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
    checks,
    missions: missions
      .filter((m) => m.status !== "completed")
      .slice(0, HEALTH_MISSIONS)
      .map((m) => {
        const tasks = m.requiredTaskIds.flatMap((taskId) => byId.get(taskId) ?? []);
        return {
          recordId: m.recordId,
          title: caption(m.title),
          // Inside a mission every task is planned, so that check does not apply.
          score: healthScore(healthChecks(state, nowMs, tasks, [])),
          tasks: tasks.length,
        };
      }),
  };
};

const GRAPH_NODES = 160;
const GRAPH_EDGES = 400;

const projectWorkGraph = (state: ProjectWorkReducerState): ProjectWorkGraphRead => {
  const candidates: Array<ProjectWorkGraphNode & { readonly updatedAt: string }> = [];
  const edges: Array<ProjectWorkGraphEdge> = [];
  const missions = liveMissions(state);
  for (const m of missions)
    candidates.push({
      id: `mission:${m.recordId}`,
      kind: "mission",
      refId: m.recordId,
      label: caption(m.title),
      state: m.status,
      updatedAt: m.updatedAt,
    });
  for (const task of state.tasks)
    if (task.state !== "canceled")
      candidates.push({
        id: `task:${task.taskId}`,
        kind: "task",
        refId: task.taskId,
        label: caption(task.title),
        state: task.state,
        updatedAt: task.updatedAt,
      });
  for (const d of state.decisions ?? [])
    candidates.push({
      id: `decision:${d.decisionId}`,
      kind: "decision",
      refId: d.decisionId,
      label: caption(d.title),
      state: d.state,
      updatedAt: d.updatedAt,
    });
  for (const k of state.knowledge ?? [])
    candidates.push({
      id: `knowledge:${k.knowledgeId}`,
      kind: "knowledge",
      refId: k.knowledgeId,
      label: caption(k.title),
      updatedAt: k.updatedAt,
    });
  for (const m of missions)
    for (const taskId of m.requiredTaskIds)
      edges.push({ from: `mission:${m.recordId}`, to: `task:${taskId}`, kind: "includes" });
  for (const r of state.relationships)
    edges.push({ from: `task:${r.fromTaskId}`, to: `task:${r.toTaskId}`, kind: r.kind });
  for (const record of state.foundationRecords ?? [])
    if (
      record.kind === "task-membership" &&
      record.status === "active" &&
      record.parentTaskId !== undefined
    )
      edges.push({
        from: `task:${record.parentTaskId}`,
        to: `task:${record.taskId}`,
        kind: "parent-of",
      });
  for (const k of state.knowledge ?? []) {
    if (k.sourceKind === "task")
      edges.push({ from: `task:${k.sourceId}`, to: `knowledge:${k.knowledgeId}`, kind: "learned" });
    if (k.supersedesKnowledgeId !== undefined)
      edges.push({
        from: `knowledge:${k.knowledgeId}`,
        to: `knowledge:${k.supersedesKnowledgeId}`,
        kind: "supersedes",
      });
  }
  for (const d of state.decisions ?? [])
    if (d.supersedesDecisionId !== undefined)
      edges.push({
        from: `decision:${d.decisionId}`,
        to: `decision:${d.supersedesDecisionId}`,
        kind: "supersedes",
      });
  const known = new Set(candidates.map((node) => node.id));
  const linked = new Set<string>();
  const valid = edges.filter((edge) => {
    if (!known.has(edge.from) || !known.has(edge.to) || edge.from === edge.to) return false;
    linked.add(edge.from);
    linked.add(edge.to);
    return true;
  });
  const KIND_ORDER = ["mission", "task", "decision", "knowledge"];
  const kept = candidates
    .filter((node) => linked.has(node.id))
    .toSorted(
      (a, b) =>
        KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, GRAPH_NODES);
  const included = new Set(kept.map((node) => node.id));
  return {
    projectId: ProjectId.make(state.projectId),
    revision: state.revision,
    nodes: kept.map(({ updatedAt: _updatedAt, ...node }) => node),
    edges: valid
      .filter((edge) => included.has(edge.from) && included.has(edge.to))
      .slice(0, GRAPH_EDGES),
    hidden: candidates.length - kept.length,
  };
};

const ROADMAP_MISSIONS = 64;

const earliest = (values: ReadonlyArray<string | undefined>) =>
  values.reduce<string | undefined>(
    (min, value) => (value !== undefined && (min === undefined || value < min) ? value : min),
    undefined,
  );

const projectWorkRoadmap = (state: ProjectWorkReducerState): ProjectWorkRoadmapRead => {
  const missions = liveMissions(state);
  const tasks = new Map(state.tasks.map((task) => [task.taskId as string, task]));
  const planned = missionByTask(missions);
  const attempts = groupBy(state.attempts, (a) => a.taskId);
  const graph = prerequisites(state);
  return {
    projectId: ProjectId.make(state.projectId),
    revision: state.revision,
    missions: missions.slice(0, ROADMAP_MISSIONS).map((m) => {
      const own = m.requiredTaskIds.flatMap((taskId) => tasks.get(taskId) ?? []);
      const startedAt = earliest(
        own.flatMap((task) => (attempts.get(task.taskId) ?? []).map((a) => a.startedAt)),
      );
      const done = own.length > 0 && own.every((task) => task.state === "completed");
      const finishedAt = done
        ? own.reduce((max, task) => {
            const at = task.completedAt ?? task.updatedAt;
            return at > max ? at : max;
          }, "")
        : undefined;
      const plannedAt = earliest(own.map((task) => task.createdAt));
      const dependsOn = new Set<string>();
      for (const task of own)
        for (const prerequisite of graph.get(task.taskId) ?? []) {
          const owner = planned.get(prerequisite);
          if (owner !== undefined && owner.recordId !== m.recordId) dependsOn.add(owner.recordId);
        }
      return {
        recordId: m.recordId,
        title: caption(m.title),
        objective: caption(m.objective),
        status: m.status,
        progress: countTaskStates(m.requiredTaskIds.map((taskId) => tasks.get(taskId)?.state)),
        updatedAt: m.updatedAt,
        ...(plannedAt === undefined ? {} : { plannedAt }),
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(finishedAt === undefined ? {} : { finishedAt }),
        dependsOn: [...dependsOn].slice(0, 16),
      };
    }),
    hasMore: missions.length > ROADMAP_MISSIONS,
    unplanned: countTaskStates(
      state.tasks.filter((task) => !planned.has(task.taskId)).map((task) => task.state),
    ),
  };
};

const decodeTrace = Schema.decodeUnknownSync(ProjectWorkTraceRead);
const decodeHealth = Schema.decodeUnknownSync(ProjectWorkHealthRead);
const decodeGraph = Schema.decodeUnknownSync(ProjectWorkGraphRead);
const decodeRoadmap = Schema.decodeUnknownSync(ProjectWorkRoadmapRead);

export type ProjectWorkInsightView =
  | {
      readonly view: "trace";
      readonly offset: number;
      readonly limit: number;
      readonly gapsOnly: boolean;
    }
  | { readonly view: "health" | "graph" | "roadmap" };

/** Decodes each bounded view so future record fields cannot leak bodies through this boundary. */
export const projectWorkInsight = (
  state: ProjectWorkReducerState,
  view: ProjectWorkInsightView,
  nowMs: number,
) => {
  switch (view.view) {
    case "trace":
      return decodeTrace(projectWorkTrace(state, view));
    case "health":
      return decodeHealth(projectWorkHealth(state, nowMs));
    case "graph":
      return decodeGraph(projectWorkGraph(state));
    case "roadmap":
      return decodeRoadmap(projectWorkRoadmap(state));
  }
};
