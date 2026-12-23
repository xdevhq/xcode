import {
  CommandId,
  ProjectId,
  ProjectWorkTaskId,
  type ProjectWorkAttribution,
  type ProjectWorkBoardItem,
  type ProjectWorkBoardOp,
} from "@xcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { projectWorkBoardRead } from "./ProjectWorkBoard.ts";
import {
  applyProjectWorkEvents,
  decideProjectWorkCommand,
  emptyProjectWorkReducerState,
  type ProjectWorkReducerState,
} from "./ProjectWorkDecider.ts";

const projectId = ProjectId.make("project-1");
const at = "2026-12-01T10:00:00.000Z";
const attribution: ProjectWorkAttribution = {
  actor: { kind: "human", id: "riley" },
  source: { kind: "web", id: "client-1" },
  recordedAt: at,
};
const note = (itemId: string, x = 0): ProjectWorkBoardItem => ({
  itemId,
  kind: "note",
  x,
  y: 0,
  w: 160,
  h: 120,
  text: itemId,
  color: "yellow",
});

let sequence = 0;
const apply = (state: ProjectWorkReducerState, ops: ReadonlyArray<ProjectWorkBoardOp>) =>
  applyProjectWorkEvents(
    state,
    decideProjectWorkCommand(state, {
      type: "project-work.board.apply",
      commandId: CommandId.make(`board-${sequence++}`),
      projectId,
      ops,
      appliedAt: at,
      attribution,
    }),
  );

describe("project board", () => {
  it("keeps items and links in one batch, moves items in place, and drops links with their item", () => {
    const drawn = apply(emptyProjectWorkReducerState(projectId), [
      { op: "put-item", item: note("a") },
      { op: "put-item", item: note("b", 240) },
      { op: "put-link", link: { linkId: "a-b", from: "a", to: "b", label: "then" } },
    ]);
    expect(projectWorkBoardRead(drawn)).toMatchObject({
      projectId,
      revision: 1,
      items: [{ itemId: "a" }, { itemId: "b", x: 240, updatedAt: at }],
      links: [{ linkId: "a-b", from: "a", to: "b", label: "then" }],
    });

    const moved = apply(drawn, [{ op: "put-item", item: note("b", 480) }]);
    expect(projectWorkBoardRead(moved).items.map((item) => [item.itemId, item.x])).toEqual([
      ["a", 0],
      ["b", 480],
    ]);

    const removed = apply(moved, [{ op: "remove-item", itemId: "a" }]);
    expect(projectWorkBoardRead(removed)).toMatchObject({ items: [{ itemId: "b" }], links: [] });
    // Board edits stay out of the activity feed; the history still records each batch.
    expect(removed.activities).toEqual([]);
    expect(removed.history?.map((entry) => entry.type)).toEqual([
      "project-work.board.applied",
      "project-work.board.applied",
      "project-work.board.applied",
    ]);
  });

  it("rejects a link to a missing item and a link to a task that doesn't exist, changing nothing", () => {
    const empty = emptyProjectWorkReducerState(projectId);
    expect(() =>
      apply(empty, [
        { op: "put-item", item: note("a") },
        { op: "put-link", link: { linkId: "a-x", from: "a", to: "x" } },
      ]),
    ).toThrow(/isn't on the board/);
    expect(() =>
      apply(empty, [
        { op: "put-item", item: { ...note("a"), taskId: ProjectWorkTaskId.make("missing") } },
      ]),
    ).toThrow();
    expect(projectWorkBoardRead(empty)).toMatchObject({ items: [], links: [] });
  });

  it("reads an empty board from a checkpoint written before boards existed", () => {
    const { board: _board, ...legacy } = emptyProjectWorkReducerState(projectId);
    expect(projectWorkBoardRead(legacy)).toEqual({ projectId, revision: 0, items: [], links: [] });
    expect(
      projectWorkBoardRead(apply(legacy, [{ op: "put-item", item: note("a") }])).items,
    ).toHaveLength(1);
  });
});
