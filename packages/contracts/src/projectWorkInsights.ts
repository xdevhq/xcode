import * as Schema from "effect/Schema";
import { IsoDateTime, ProjectId } from "./baseSchemas.ts";
import { ProjectWorkTaskCounts } from "./projectTeamSupervision.ts";

const Integer = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
const Caption = Schema.String.check(Schema.isMaxLength(240));
const Identity = { projectId: ProjectId, revision: Integer };

const TraceRow = Schema.Struct({
  taskId: Id,
  title: Caption,
  state: Id,
  missionId: Schema.optionalKey(Id),
  specified: Schema.Boolean,
  approved: Schema.Boolean,
  criteria: Schema.Struct({ total: Integer, required: Integer, met: Integer, waived: Integer }),
  evidence: Integer,
  tests: Integer,
  reviews: Integer,
  attempts: Integer,
  failedAttempts: Integer,
  updatedAt: IsoDateTime,
});
export type ProjectWorkTraceRow = typeof TraceRow.Type;

/** Requirement-to-proof coverage per task. Gap counts cover the whole project, rows are paged. */
export const ProjectWorkTraceRead = Schema.Struct({
  ...Identity,
  gaps: Schema.Struct({
    tasks: Integer,
    unspecified: Integer,
    unapproved: Integer,
    unmet: Integer,
    unverified: Integer,
  }),
  missions: Schema.Array(Schema.Struct({ recordId: Id, title: Caption })).check(
    Schema.isMaxLength(64),
  ),
  rows: Schema.Array(TraceRow).check(Schema.isMaxLength(128)),
  offset: Integer,
  hasMore: Schema.Boolean,
});
export type ProjectWorkTraceRead = typeof ProjectWorkTraceRead.Type;

const HealthCheck = Schema.Struct({
  check: Id,
  severity: Id,
  count: Integer,
  applicable: Integer,
  tasks: Schema.Array(Schema.Struct({ taskId: Id, title: Caption })).check(Schema.isMaxLength(8)),
});
export type ProjectWorkHealthCheck = typeof HealthCheck.Type;

const Score = Integer.check(Schema.isLessThanOrEqualTo(100));

/** Deterministic project checks; the score is derived from them, never from a model. */
export const ProjectWorkHealthRead = Schema.Struct({
  ...Identity,
  score: Score,
  checkedAt: IsoDateTime,
  checks: Schema.Array(HealthCheck).check(Schema.isMaxLength(16)),
  /** The same checks scored over each live mission's tasks. */
  missions: Schema.Array(
    Schema.Struct({ recordId: Id, title: Caption, score: Score, tasks: Integer }),
  ).check(Schema.isMaxLength(8)),
});
export type ProjectWorkHealthRead = typeof ProjectWorkHealthRead.Type;

const GraphNode = Schema.Struct({
  id: Id,
  kind: Id,
  refId: Id,
  label: Caption,
  state: Schema.optionalKey(Id),
});
export type ProjectWorkGraphNode = typeof GraphNode.Type;
const GraphEdge = Schema.Struct({ from: Id, to: Id, kind: Id });
export type ProjectWorkGraphEdge = typeof GraphEdge.Type;

/** Linked work only: nodes without an edge are counted in `hidden`, not sent. */
export const ProjectWorkGraphRead = Schema.Struct({
  ...Identity,
  nodes: Schema.Array(GraphNode).check(Schema.isMaxLength(160)),
  edges: Schema.Array(GraphEdge).check(Schema.isMaxLength(400)),
  hidden: Integer,
});
export type ProjectWorkGraphRead = typeof ProjectWorkGraphRead.Type;

const RoadmapMission = Schema.Struct({
  recordId: Id,
  title: Caption,
  objective: Caption,
  status: Id,
  progress: ProjectWorkTaskCounts,
  updatedAt: IsoDateTime,
  /** When the first of its tasks was created. Missions carry no dates of their own. */
  plannedAt: Schema.optionalKey(IsoDateTime),
  /** When the first attempt on one of its tasks started. */
  startedAt: Schema.optionalKey(IsoDateTime),
  /** When its last task completed, once all of them have. */
  finishedAt: Schema.optionalKey(IsoDateTime),
  /** Missions holding a prerequisite of one of this mission's tasks. */
  dependsOn: Schema.Array(Id).check(Schema.isMaxLength(16)),
});
export type ProjectWorkRoadmapMission = typeof RoadmapMission.Type;

export const ProjectWorkRoadmapRead = Schema.Struct({
  ...Identity,
  missions: Schema.Array(RoadmapMission).check(Schema.isMaxLength(64)),
  hasMore: Schema.Boolean,
  unplanned: ProjectWorkTaskCounts,
});
export type ProjectWorkRoadmapRead = typeof ProjectWorkRoadmapRead.Type;
