import { EnvironmentId, ProjectId, ProjectWorkTaskId } from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { WorkHomeOverview, type WorkHomeView } from "./WorkHomeOverview";

const refs = vi.hoisted(() => ({ environmentId: "home-env", projectId: "home-project" }));

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => () => {},
}));
// The real pane needs a connected environment; Stage only has to hand it the right thread.
vi.mock("../chat/SideThreadPane", () => ({
  default: ({ surface }: { surface: { threadId: string } }) => <p>Thread {surface.threadId}</p>,
}));
vi.mock("../../state/queries", async (original) => ({
  ...(await original<typeof import("../../state/queries")>()),
  useTurnItemDetail: () => ({
    data: { item: { type: "command_execution", status: "completed", output: "12 passed" } },
  }),
}));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useThreadVisibleTurnItems: (ref: { threadId: string } | null) =>
    ref === null
      ? []
      : [
          {
            sourceItemId: `${ref.threadId}-run`,
            item: {
              id: `${ref.threadId}-run`,
              type: "command_execution",
              status: "completed",
              input: `test ${ref.threadId}`,
              outputOmitted: true,
              startedAt: DateTime.makeUnsafe(0),
              updatedAt: DateTime.makeUnsafe(0),
            },
          },
        ],
  useProjects: () => [
    { environmentId: refs.environmentId, id: refs.projectId, title: "billing-api" },
  ],
}));
vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  useEnvironment: () => ({ label: "Laptop" }),
}));
vi.mock("../../state/attention", () => {
  const at = new Date(Date.now() - 12 * 60_000).toISOString();
  const task = (taskId: string, title: string, state: string) => ({
    projectId: refs.projectId,
    taskId,
    title,
    state,
    at,
    worker: { name: "Lena", role: "implementer" },
  });
  return {
    useAttentionEntries: () => [
      {
        type: "work",
        key: "question",
        environmentId: refs.environmentId,
        item: {
          projectId: refs.projectId,
          key: "question",
          surface: "overview",
          kind: "question",
          reason: "Answer needed",
          title: "Account timezone or UTC?",
          at,
        },
      },
    ],
    useWorkHome: () => ({
      stats: { needsYou: 1, running: 2, inReview: 0, doneThisWeek: 3 },
      active: [
        {
          ...refs,
          needsYou: 1,
          running: 2,
          inReview: 0,
          open: 0,
          active: [
            task("schema", "Schema contract", "in-progress"),
            task("csv", "CSV writer", "in-progress"),
          ],
          recent: [],
          lastChangedAt: at,
        },
      ],
      quiet: [],
    }),
  };
});
vi.mock("../../state/projectWork", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const node = (id: string, label: string) => ({
    id: `task:${id}`,
    kind: "task",
    refId: id,
    label,
    state: "in-progress",
  });
  const graph = {
    projectId: refs.projectId,
    revision: 1,
    nodes: [node("csv", "CSV writer"), node("schema", "Schema contract")],
    edges: [{ from: "task:csv", to: "task:schema", kind: "depends-on" }],
    hidden: 0,
  };
  const row = (taskId: string, title: string, state: string, met: number) => ({
    taskId,
    title,
    state,
    specified: true,
    approved: true,
    criteria: { total: 3, required: 3, met, waived: 0 },
    evidence: 0,
    tests: 0,
    reviews: 0,
    attempts: 1,
    failedAttempts: 0,
    updatedAt: new Date().toISOString(),
  });
  const trace = {
    projectId: refs.projectId,
    revision: 1,
    gaps: { tasks: 2, unspecified: 0, unapproved: 0, unmet: 0, unverified: 0 },
    missions: [],
    rows: [
      row("schema", "Schema contract", "in-progress", 1),
      row("csv", "CSV writer", "failed", 2),
    ],
    offset: 0,
    hasMore: false,
  };
  const bindings = ["csv", "schema"].map((taskId) => ({
    taskId,
    status: "running",
    workerThreadId: `${taskId}-thread`,
  }));
  const supervision = {
    availability: "available",
    bindings: { items: bindings },
    questions: { items: [] },
  };
  const family = Atom.family((operation: string) =>
    Atom.make({
      status: "ready",
      label: null,
      result: AsyncResult.success(null),
      value: null,
      page: null,
      special:
        operation === "graph"
          ? { operation, value: graph }
          : operation === "trace"
            ? { operation, value: trace }
            : operation === "supervision"
              ? { operation, value: supervision }
              : null,
    }),
  );
  return {
    projectWorkEnvironment: {
      write: { permissionAtom: () => Atom.make(true) },
      issue: { permissionAtom: () => Atom.make(false) },
      delivery: { permissionAtom: () => Atom.make(false) },
      read: (target: { input: { operation: string } }) => family(target.input.operation),
    },
  };
});

it("maps each project's moving tasks, then shows each one in Live and Monitor", async () => {
  await page.viewport(1440, 900);
  const onOpen = vi.fn();
  function Home() {
    const [view, setView] = useState<WorkHomeView>("canvases");
    return (
      <div className="flex h-screen">
        <WorkHomeOverview view={view} onViewChange={setView} onOpen={onOpen} />
      </div>
    );
  }
  await using screen = await render(<Home />);
  const target = {
    environmentId: EnvironmentId.make(refs.environmentId),
    projectId: ProjectId.make(refs.projectId),
  };

  const canvas = screen.getByRole("article", { name: "billing-api" });
  const schema = canvas.getByRole("button", { name: /Schema contract/ });
  const csv = canvas.getByRole("button", { name: /CSV writer/ });
  await expect.element(schema).toBeVisible();
  // The prerequisite sits left of the task that waits on it.
  expect(schema.element().getBoundingClientRect().right).toBeLessThan(
    csv.element().getBoundingClientRect().left,
  );
  await userEvent.click(csv);
  expect(onOpen).toHaveBeenLastCalledWith(
    expect.objectContaining({ ...target, section: "tasks", taskId: ProjectWorkTaskId.make("csv") }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Answer: Account timezone or UTC?" }));
  expect(onOpen).toHaveBeenLastCalledWith({ ...target, section: "overview" });

  await userEvent.click(screen.getByRole("button", { name: "Live", exact: true }));
  const details = screen.getByRole("complementary", { name: "Details" });
  await expect
    .element(details.getByRole("heading", { name: "Account timezone or UTC?" }))
    .toBeVisible();
  const active = screen.getByRole("region", { name: "Active work" });
  // Stuck work comes first, with the stuck step named for screen readers.
  await expect
    .poll(() => active.getByRole("button").first().element().textContent)
    .toMatch(/CSV writer.*Build, stuck.*Verify 2\/3/);
  await userEvent.click(active.getByRole("button", { name: /Schema contract/ }));
  await expect.element(details.getByText("1 of 3 criteria met · 1 attempt")).toBeVisible();
  await userEvent.click(details.getByRole("button", { name: "Open task" }));
  expect(onOpen).toHaveBeenLastCalledWith({ ...target, section: "tasks", taskId: "schema" });

  await userEvent.click(screen.getByRole("button", { name: "Monitor", exact: true }));
  const card = screen.getByRole("article", { name: "CSV writer" });
  await expect.element(card.getByText("Lena")).toBeVisible();
  await expect.element(card.getByText("test csv-thread")).toBeVisible();
  await expect.element(card.getByText("12 passed")).toBeVisible();

  // Clicking anywhere on a card, text included, puts its thread on stage beside the others.
  await userEvent.click(card);
  await expect.element(screen.getByText("Thread csv-thread")).toBeVisible();
  await expect.element(card).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("article", { name: "Schema contract" }));
  await expect.element(screen.getByText("Thread schema-thread")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(screen.getByRole("article", { name: "Schema contract" }).getByRole("button"))
    .toHaveFocus();
  await expect.element(card).toBeVisible();
});
