import { EnvironmentId, ProjectId } from "@xcode/contracts";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { WorkGraph } from "./WorkGraph";
import { WorkHealth } from "./WorkHealth";
import { WorkRoadmap } from "./WorkRoadmap";
import { WorkTrace } from "./WorkTrace";
import type { WorkWriter } from "./useWorkWriter";

const reads = vi.hoisted(() => [] as Array<{ operation: string; state?: string }>);

vi.mock("../../state/projectWork", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const { normalizeProjectWorkPage } = await import("@xcode/client-runtime/state/project-work");
  const at = "2026-01-01T10:00:00.000Z";
  const projectId = "insights-project";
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
  const day = 86_400_000;
  const ago = (days: number) => new Date(Date.now() - days * day).toISOString();
  const row = (
    taskId: string,
    title: string,
    state: string,
    overrides: Record<string, unknown> = {},
  ) => ({
    taskId,
    title,
    state,
    specified: true,
    approved: true,
    criteria: { total: 2, required: 2, met: 1, waived: 0 },
    evidence: 0,
    tests: 0,
    reviews: 0,
    attempts: 1,
    failedAttempts: 0,
    updatedAt: at,
    ...overrides,
  });
  const rows = [
    row("t-1", "Draft the schema", "ready", {
      missionId: "m",
      evidence: 2,
      tests: 2,
      criteria: { total: 2, required: 2, met: 2, waived: 0 },
    }),
    row("t-2", "Ship the export", "completed", { missionId: "m" }),
    row("t-3", "Retry queue with backoff", "failed", {
      missionId: "m",
      attempts: 3,
      failedAttempts: 2,
    }),
    row("t-4", "Admin export settings", "draft", {
      specified: false,
      approved: false,
      attempts: 0,
      criteria: { total: 0, required: 0, met: 0, waived: 0 },
    }),
    row("t-5", "Webhook signatures", "in-review", {
      evidence: 3,
      tests: 2,
      reviews: 1,
      criteria: { total: 3, required: 2, met: 2, waived: 0 },
    }),
    row("t-6", "Invoice line items", "in-progress", { approved: false }),
  ];
  const check = (id: string, severity: string, count: number, applicable: number) => ({
    check: id,
    severity,
    count,
    applicable,
    tasks: rows.slice(0, count).map((r) => ({ taskId: r.taskId, title: r.title })),
  });
  const values: Record<string, (input: { state?: string }) => unknown> = {
    trace: (input) => ({
      projectId,
      revision: 3,
      gaps: { tasks: 6, unspecified: 1, unapproved: 1, unmet: 1, unverified: 0 },
      missions: [{ recordId: "m", title: "Usage export" }],
      rows:
        input.state === "gaps"
          ? rows.filter((r) => ["t-2", "t-4", "t-6"].includes(r.taskId))
          : rows,
      offset: 0,
      hasMore: false,
    }),
    health: () => ({
      projectId,
      revision: 3,
      score: 62,
      checkedAt: at,
      checks: [
        {
          ...check("dependency-cycle", "high", 2, 4),
          tasks: [
            { taskId: "t-1", title: "Draft the schema" },
            { taskId: "t-2", title: "Ship the export" },
          ],
        },
        check("stale-in-progress", "medium", 1, 5),
        check("unplanned", "low", 2, 5),
        check("unapproved", "low", 1, 4),
        check("failed", "high", 0, 6),
        check("blocked", "medium", 0, 5),
        check("dangling-dependency", "medium", 0, 4),
        check("review-backlog", "low", 0, 5),
        check("unverified-completion", "high", 0, 0),
      ],
      missions: [
        { recordId: "m", title: "Usage export", score: 58, tasks: 3 },
        { recordId: "n", title: "Billing alerts", score: 100, tasks: 2 },
      ],
    }),
    graph: () => ({
      projectId,
      revision: 3,
      nodes: [
        { id: "mission:m", kind: "mission", refId: "m", label: "Usage export", state: "active" },
        ...rows.map((r) => ({
          id: `task:${r.taskId}`,
          kind: "task",
          refId: r.taskId,
          label: r.title,
          state: r.state,
        })),
        { id: "knowledge:k", kind: "knowledge", refId: "k", label: "Exports stream, never buffer" },
      ],
      edges: [
        { from: "mission:m", to: "task:t-1", kind: "includes" },
        { from: "mission:m", to: "task:t-2", kind: "includes" },
        { from: "mission:m", to: "task:t-3", kind: "includes" },
        { from: "task:t-2", to: "task:t-1", kind: "depends-on" },
        { from: "task:t-3", to: "task:t-2", kind: "depends-on" },
        { from: "task:t-5", to: "task:t-6", kind: "blocks" },
        { from: "task:t-4", to: "task:t-6", kind: "relates-to" },
        { from: "task:t-1", to: "knowledge:k", kind: "learned" },
      ],
      hidden: 4,
    }),
    roadmap: () => ({
      projectId,
      revision: 3,
      missions: [
        {
          recordId: "m",
          title: "Usage export",
          objective: "Accounts can export a month of usage.",
          status: "active",
          progress: { ...counts, ready: 1, "in-progress": 1, completed: 2, total: 4 },
          updatedAt: at,
          plannedAt: ago(20),
          startedAt: ago(12),
          dependsOn: [],
        },
        {
          recordId: "o",
          title: "Webhook hardening",
          objective: "",
          status: "active",
          progress: { ...counts, "in-progress": 2, failed: 1, completed: 1, total: 4 },
          updatedAt: at,
          plannedAt: ago(30),
          startedAt: ago(25),
          dependsOn: [],
        },
        {
          recordId: "n",
          title: "Billing alerts",
          objective: "",
          status: "draft",
          progress: { ...counts, draft: 2, total: 2 },
          updatedAt: at,
          plannedAt: ago(3),
          dependsOn: ["m"],
        },
        {
          recordId: "p",
          title: "Invoice PDFs",
          objective: "",
          status: "completed",
          progress: { ...counts, completed: 3, total: 3 },
          updatedAt: at,
          plannedAt: ago(40),
          startedAt: ago(35),
          finishedAt: ago(10),
          dependsOn: [],
        },
        {
          recordId: "q",
          title: "Tax by region",
          objective: "",
          status: "paused",
          progress: { ...counts, draft: 1, total: 1 },
          updatedAt: at,
          dependsOn: [],
        },
      ],
      hasMore: false,
      unplanned: { ...counts, ready: 3, total: 3 },
    }),
  };
  const family = Atom.family((key: string) => {
    const { input } = JSON.parse(key);
    reads.push(input);
    const page =
      input.operation === "activities"
        ? { projectId, revision: 3, items: [], hasMore: false, offset: 0, limit: input.limit }
        : null;
    const special = values[input.operation]?.(input) ?? null;
    const value = special ?? page;
    return Atom.make({
      status: "ready",
      label: null,
      result: AsyncResult.success(value),
      value,
      page: page === null ? null : normalizeProjectWorkPage(input, page),
      special: special === null ? null : { operation: input.operation, value: special },
    });
  });
  return { projectWorkEnvironment: { read: (target: unknown) => family(JSON.stringify(target)) } };
});

const writer = (submit: WorkWriter["submit"]): WorkWriter => ({
  canWrite: true,
  canIssue: false,
  canDeliver: false,
  pendingKey: null,
  failure: null,
  submit,
  runIssue: vi.fn(async () => null),
  runDelivery: vi.fn(async () => null),
  failureFor: () => null,
  dismiss: () => {},
});
const scope = {
  environmentId: EnvironmentId.make("insights-env"),
  projectId: ProjectId.make("insights-project"),
  checkoutPath: "/demo",
};

const wide = (children: ReactNode) => (
  <div className="@container/work" style={{ width: 1400 }}>
    {children}
  </div>
);

it("turns a failing health check into a task that names the affected work", async () => {
  const submit = vi.fn<WorkWriter["submit"]>(async () => true);
  const opened = vi.fn();
  await using screen = await render(
    wide(<WorkHealth scope={scope} writer={writer(submit)} onOpenTask={opened} />),
  );
  await expect
    .element(screen.getByRole("meter", { name: "Health score" }))
    .toHaveAttribute("aria-valuenow", "62");
  await expect.element(screen.getByText("4 of 8 checks pass", { exact: false })).toBeVisible();
  await expect.element(screen.getByRole("img", { name: /Dependencies 50/ })).toBeVisible();
  await expect.element(screen.getByText("Usage export", { exact: false })).toBeVisible();
  await screen.getByRole("button", { name: "Fix as task" }).first().click();
  expect(submit).toHaveBeenCalledOnce();
  const intent = submit.mock.calls[0]?.[3] as { title: string; summary: string } | undefined;
  expect(intent).toMatchObject({
    type: "project-work.task.create",
    expectedRevision: 3,
    title: "Break the dependency cycle",
  });
  expect(intent?.summary).toContain("- Ship the export (t-2)");
  expect(opened).toHaveBeenCalledOnce();
});

it("traces each task from specification to proof and narrows the matrix to gaps", async () => {
  await using screen = await render(wide(<WorkTrace scope={scope} onOpenTask={() => {}} />));
  const matrix = screen.getByRole("table");
  await expect.element(matrix.getByRole("img", { name: "Work: Gap" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Add proof" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Check criteria" })).toBeVisible();
  await screen.getByRole("button", { name: /Webhook signatures/ }).click();
  await expect.element(screen.getByText("1 review")).toBeVisible();
  await screen.getByRole("button", { name: /Gaps only/ }).click();
  await expect.element(matrix.getByText("Draft the schema")).not.toBeInTheDocument();
  expect(reads.some((read) => read.operation === "trace" && read.state === "gaps")).toBe(true);
});

it("shows what a change to a graph item reaches and opens its task", async () => {
  const opened = vi.fn();
  await using screen = await render(
    wide(
      <WorkGraph
        scope={scope}
        onOpenTask={opened}
        onOpenKnowledge={() => {}}
        onOpenRoadmap={() => {}}
      />,
    ),
  );
  await expect.element(screen.getByText("4 unlinked items hidden", { exact: false })).toBeVisible();
  await screen.getByRole("button", { name: "Draft the schema", exact: true }).click();
  await expect
    .element(screen.getByRole("heading", { name: /Impact radius · 4 items/ }))
    .toBeVisible();
  await screen.getByRole("button", { name: "Open task" }).click();
  expect(opened).toHaveBeenCalledWith("t-1");
});

it("lays missions on a timeline in lanes and links dependent missions", async () => {
  await using screen = await render(wide(<WorkRoadmap scope={scope} onOpenTasks={() => {}} />));
  await expect.element(screen.getByText("Now", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Usage export")).toBeVisible();
  await expect.element(screen.getByText("Lands around", { exact: false })).toBeVisible();
  await expect
    .element(screen.getByText("1 task blocked or failed", { exact: false }))
    .toBeVisible();
  await expect.element(screen.getByText("Tax by region")).toBeVisible();
  await expect.element(screen.getByText("3 open tasks aren't part of any mission.")).toBeVisible();
});
