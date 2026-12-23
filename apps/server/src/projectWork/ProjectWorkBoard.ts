import * as Schema from "effect/Schema";
import {
  PROJECT_WORK_BOARD_MAX_ITEMS,
  ProjectWorkBoardRead,
  PROJECT_WORK_BOARD_MAX_LINKS,
  type ProjectWorkBoardItemRead,
  type ProjectWorkBoardLink,
  type ProjectWorkBoardOp,
} from "@xcode/contracts";

import type { ProjectWorkReducerState } from "./ProjectWorkDecider.ts";
import { ProjectWorkPolicyError } from "./ProjectWorkPolicy.ts";

export interface ProjectWorkBoardState {
  readonly items: ReadonlyArray<ProjectWorkBoardItemRead>;
  readonly links: ReadonlyArray<ProjectWorkBoardLink>;
}

export const emptyProjectWorkBoard: ProjectWorkBoardState = { items: [], links: [] };

const invalid = (message: string, details?: Record<string, string>) =>
  new ProjectWorkPolicyError({
    code: "invalid-state",
    message,
    ...(details === undefined ? {} : { details }),
  });

/**
 * Applies one batch in order. Edits are last-writer-wins per item, so removing something already
 * gone is a no-op; a link must still end on two items that exist once the batch is applied.
 */
export const applyProjectWorkBoardOps = (
  board: ProjectWorkBoardState,
  ops: ReadonlyArray<ProjectWorkBoardOp>,
  appliedAt: string,
): ProjectWorkBoardState => {
  const items = new Map(board.items.map((item) => [item.itemId, item]));
  const links = new Map(board.links.map((link) => [link.linkId, link]));
  for (const op of ops) {
    switch (op.op) {
      case "put-item":
        items.set(op.item.itemId, { ...op.item, updatedAt: appliedAt });
        break;
      case "remove-item":
        items.delete(op.itemId);
        for (const [linkId, link] of links)
          if (link.from === op.itemId || link.to === op.itemId) links.delete(linkId);
        break;
      case "put-link":
        if (op.link.from === op.link.to)
          throw invalid("A link needs two different items.", { linkId: op.link.linkId });
        links.set(op.link.linkId, op.link);
        break;
      case "remove-link":
        links.delete(op.linkId);
        break;
    }
  }
  for (const link of links.values())
    if (!items.has(link.from) || !items.has(link.to))
      throw invalid("A link points at an item that isn't on the board.", { linkId: link.linkId });
  if (items.size > PROJECT_WORK_BOARD_MAX_ITEMS)
    throw invalid(`A board holds at most ${PROJECT_WORK_BOARD_MAX_ITEMS} items.`);
  if (links.size > PROJECT_WORK_BOARD_MAX_LINKS)
    throw invalid(`A board holds at most ${PROJECT_WORK_BOARD_MAX_LINKS} links.`);
  return { items: [...items.values()], links: [...links.values()] };
};

const decodeBoard = Schema.decodeUnknownSync(ProjectWorkBoardRead);

/** The whole board in one read; its caps keep it within one bounded payload. */
export const projectWorkBoardRead = (state: ProjectWorkReducerState) =>
  decodeBoard({
    projectId: state.projectId,
    revision: state.revision,
    items: state.board?.items ?? [],
    links: state.board?.links ?? [],
  });
