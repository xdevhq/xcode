import { EnvironmentId, ProjectId } from "@xcode/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { WorkOverview } from "./WorkOverview";
import type { WorkWriter } from "./useWorkWriter";

vi.mock("../../state/projectWork", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const { normalizeProjectWorkPage } = await import("@xcode/client-runtime/state/project-work");
  const at = "2026-01-01T10:00:00.000Z";
  const projectId = "overview-project";
  const base = { projectId, revision: 0, generation: 0, updatedAt: at };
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
    total: 0,
  };
  const question = {
    ...base,
    recordId: "question-1",
    kind: "question",
    status: "pending",
    taskId: "task-1",
    senderId: "member-1",
    targetGateId: "gate-1",
    targetRevision: 2,
    body: "Should export days use the account timezone or UTC?",
    choices: ["Account timezone", "UTC"],
  };
  const mission = {
    ...base,
    recordId: "mission-1",
    kind: "mission",
    status: "active",
    title: "Usage export",
    objective: "Accounts can export a month of usage.",
    requiredTaskIds: ["task-1", "task-2", "task-3"],
  };
  const summary = {
    projectId,
    availability: "available",
    revision: 1,
    taskCounts: { ...counts, specified: 1, "in-review": 1, completed: 1, total: 3 },
    missions: {
      items: [
        {
          recordId: "mission-1",
          revision: 0,
          generation: 0,
          status: "active",
          supported: true,
          title: "Usage export",
          progress: { ...counts, specified: 1, "in-review": 1, completed: 1, total: 3 },
        },
      ],
      hasMore: false,
    },
    bindings: { items: [], hasMore: false },
    blockers: { items: [], hasMore: false },
    questions: {
      items: [
        {
          recordId: "question-1",
          revision: 0,
          generation: 0,
          status: "pending",
          supported: true,
          taskId: "task-1",
          senderId: "member-1",
          targetGateId: "gate-1",
          targetRevision: 2,
        },
      ],
      hasMore: false,
    },
  };
  const attribution = {
    actor: { kind: "human", displayName: "Morgan" },
    source: { kind: "web" },
    recordedAt: at,
  };
  const activity = (id: string, kind: string) => ({
    activityId: id,
    projectId,
    taskId: "task-1",
    kind,
    summary: kind,
    occurredAt: at,
    revision: 1,
    attribution,
  });
  const activities = [
    activity("a-1", "project-work.attempt.renewed"),
    activity("a-2", "project-work.task.approved"),
  ];
  const task = {
    taskId: "task-1",
    projectId,
    title: "Schedule the monthly export",
    state: "specified",
    revision: 1,
    specRevision: 1,
    watchers: [],
    createdAt: at,
    updatedAt: at,
    attribution,
  };
  const collection = (input: { operation: string; recordKind?: string }) => {
    if (input.operation === "activities") return activities;
    if (input.operation !== "foundation-records") return [];
    if (input.recordKind === "question") return [question];
    if (input.recordKind === "mission") return [mission];
    return [];
  };
  const family = Atom.family((key: string) => {
    const { input } = JSON.parse(key);
    const page = ["foundation-records", "activities", "attention"].includes(input.operation)
      ? {
          projectId,
          revision: 1,
          items: collection(input),
          hasMore: false,
          offset: input.offset ?? 0,
          limit: input.limit ?? 64,
        }
      : null;
    const value =
      input.operation === "supervision" ? summary : input.operation === "task" ? task : page;
    return Atom.make({
      status: "ready",
      label: null,
      result: AsyncResult.success(value),
      value,
      page: page === null ? null : normalizeProjectWorkPage(input, page),
      special:
        input.operation === "supervision" ? { operation: "supervision", value: summary } : null,
    });
  });
  return { projectWorkEnvironment: { read: (target: unknown) => family(JSON.stringify(target)) } };
});

const writer: WorkWriter = {
  canWrite: false,
  canIssue: false,
  canDeliver: false,
  pendingKey: null,
  failure: null,
  submit: vi.fn(async () => false),
  runIssue: vi.fn(async () => null),
  runDelivery: vi.fn(async () => null),
  failureFor: () => null,
  dismiss: () => {},
};
const scope = {
  environmentId: EnvironmentId.make("overview-env"),
  projectId: ProjectId.make("overview-project"),
  checkoutPath: "/demo",
};

it("shows what a question asks, where each mission stands, and what happened", async () => {
  await using screen = await render(
    <div style={{ width: 1100 }}>
      <WorkOverview
        scope={scope}
        title="Billing"
        environmentLabel="Dev laptop"
        writer={writer}
        onOpenTask={() => {}}
        onOpenTeam={() => {}}
        onOpenRoadmap={() => {}}
        onOpenHealth={() => {}}
        onOpenAudit={() => {}}
      />
    </div>,
  );
  await expect
    .element(screen.getByText("Should export days use the account timezone or UTC?"))
    .toBeVisible();
  await expect.element(screen.getByText("Options: Account timezone · UTC")).toBeVisible();

  // The least advanced required task is scoped but unplanned, so the mission is at Plan.
  const stage = screen.getByRole("list", { name: "Mission stage" });
  await expect
    .element(stage.getByText("Plan", { exact: true }))
    .toHaveAttribute("aria-current", "step");
  await expect.element(screen.getByText("1 of 3 done")).toBeVisible();

  const activity = screen.getByRole("region", { name: "Recent activity" });
  await expect.element(activity.getByText("Approved", { exact: true })).toBeVisible();
  await expect.element(activity.getByText("Morgan", { exact: true })).toBeVisible();
  // Lease renewals are heartbeats, not news, so the approval is the only row.
  expect(
    activity.getByRole("button", { name: /Schedule the monthly export/ }).elements(),
  ).toHaveLength(1);
});
