import { EnvironmentId, ProjectId } from "@xcode/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { WorkBoard } from "./WorkBoard";
import type { WorkWriter } from "./useWorkWriter";

vi.mock("../../state/projectWork", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const { normalizeProjectWorkPage } = await import("@xcode/client-runtime/state/project-work");
  const at = "2026-01-01T10:00:00.000Z";
  const projectId = "board-project";
  const board = {
    projectId,
    revision: 4,
    items: [
      {
        itemId: "frame",
        kind: "frame",
        x: 0,
        y: 0,
        w: 640,
        h: 320,
        text: "Export flow",
        color: "neutral",
        updatedAt: at,
      },
      {
        itemId: "read",
        kind: "step",
        x: 40,
        y: 120,
        w: 176,
        h: 56,
        text: "Read usage by day",
        color: "neutral",
        taskId: "t-1",
        updatedAt: at,
      },
      {
        itemId: "ask",
        kind: "note",
        x: 320,
        y: 96,
        w: 176,
        h: 120,
        text: "What if S3 is down?",
        color: "yellow",
        taskId: "t-1",
        updatedAt: at,
      },
      {
        itemId: "more",
        kind: "choice",
        x: 560,
        y: 240,
        w: 160,
        h: 96,
        text: "More parts?",
        color: "neutral",
        updatedAt: at,
      },
    ],
    links: [
      { linkId: "read-ask", from: "read", to: "ask", label: "retry" },
      { linkId: "read-more", from: "read", to: "more" },
    ],
  };
  const tasks = {
    projectId,
    revision: 4,
    items: [
      {
        taskId: "t-1",
        projectId,
        title: "Draft the schema",
        state: "ready",
        revision: 1,
        specRevision: 0,
        watchers: [],
        createdAt: at,
        updatedAt: at,
        attribution: { actor: { kind: "human" }, source: { kind: "web" }, recordedAt: at },
      },
    ],
    hasMore: false,
    offset: 0,
    limit: 64,
  };
  const family = Atom.family((key: string) => {
    const { input } = JSON.parse(key);
    const special = input.operation === "board" ? board : null;
    const page = input.operation === "tasks" ? tasks : null;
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

const scope = {
  environmentId: EnvironmentId.make("board-env"),
  projectId: ProjectId.make("board-project"),
  checkoutPath: "/demo",
};

it("draws the saved board and saves a new note once its text is written", async () => {
  await page.viewport(1280, 800);
  const submit = vi.fn<WorkWriter["submit"]>(async () => true);
  const writer: WorkWriter = {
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
  };
  const opened = vi.fn();
  await using screen = await render(
    <div className="flex" style={{ width: 1280, height: 760 }}>
      <WorkBoard scope={scope} writer={writer} onOpenTask={opened} />
    </div>,
  );

  const board = screen.getByRole("application", { name: "Project board" });
  await expect.element(board.getByRole("button", { name: "Read usage by day" })).toBeVisible();
  await expect.element(board.getByText("retry")).toBeVisible();
  // The step stands for a task, so it carries that task's state and is listed beside the board.
  await expect.element(board.getByText("Ready").first()).toBeVisible();
  // Two items stand for the task, which is still listed once.
  await expect.element(screen.getByRole("button", { name: /Draft the schema/ })).toBeVisible();
  // The arrow into the diamond ends on its edge, where the distances from center sum to one.
  const arrow = [...board.element().querySelectorAll("line[marker-end]")].at(-1)!;
  const across = Math.abs(Number(arrow.getAttribute("x2")) - 640) / 80;
  const down = Math.abs(Number(arrow.getAttribute("y2")) - 288) / 48;
  expect(across + down).toBeCloseTo(1);
  await userEvent.click(screen.getByRole("button", { name: /Draft the schema/ }));
  expect(opened).toHaveBeenCalledWith("t-1");

  await userEvent.click(screen.getByRole("button", { name: "Fit to screen" }));
  const panel = screen.getByRole("complementary", { name: "Board details" }).element();
  const diamond = board.getByRole("button", { name: "More parts?" });
  await expect
    .poll(() => diamond.element().getBoundingClientRect().right)
    .toBeLessThan(panel.getBoundingClientRect().left);

  await userEvent.click(screen.getByRole("button", { name: "Sticky note" }));
  await userEvent.click(board, { position: { x: 900, y: 600 } });
  await expect.poll(() => submit.mock.calls.length).toBe(1);
  const created = submit.mock.calls[0]![3] as {
    type: string;
    ops: ReadonlyArray<{ op: string; item: { itemId: string; kind: string; text: string } }>;
  };
  expect(created.type).toBe("project-work.board.apply");
  expect(created.ops[0]).toMatchObject({ op: "put-item", item: { kind: "note", text: "" } });

  await userEvent.keyboard("S3 retries back off to 1h");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.poll(() => submit.mock.calls.length).toBe(2);
  expect(submit.mock.calls[1]![3]).toMatchObject({
    ops: [
      {
        op: "put-item",
        item: { itemId: created.ops[0]!.item.itemId, text: "S3 retries back off to 1h" },
      },
    ],
  });
});
