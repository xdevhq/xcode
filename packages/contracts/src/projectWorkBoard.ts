import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ProjectId, TrimmedString } from "./baseSchemas.ts";
import { ProjectWorkTaskId } from "./projectWorkCore.ts";

/** The project whiteboard: positioned items, links between them, and bounded batches of edits. */
export const PROJECT_WORK_BOARD_MAX_ITEMS = 512;
export const PROJECT_WORK_BOARD_MAX_LINKS = 1024;
const PROJECT_WORK_BOARD_MAX_OPS = 64;

export const ProjectWorkBoardId = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(128),
);
export type ProjectWorkBoardId = typeof ProjectWorkBoardId.Type;

/** note: a sticky; step, choice, terminal: flowchart shapes; table: a title row then one row per line. */
export const ProjectWorkBoardItemKind = Schema.Literals([
  "note",
  "step",
  "choice",
  "terminal",
  "table",
  "text",
  "frame",
]);
export type ProjectWorkBoardItemKind = typeof ProjectWorkBoardItemKind.Type;

export const ProjectWorkBoardColor = Schema.Literals([
  "neutral",
  "yellow",
  "green",
  "blue",
  "purple",
  "pink",
  "orange",
]);
export type ProjectWorkBoardColor = typeof ProjectWorkBoardColor.Type;

const Coordinate = Schema.Finite.check(Schema.isBetween({ minimum: -100_000, maximum: 100_000 }));
const Size = Schema.Finite.check(Schema.isBetween({ minimum: 8, maximum: 8_000 }));
const ItemText = Schema.String.check(Schema.isMaxLength(2_000));
const LinkLabel = TrimmedString.check(Schema.isMaxLength(200));

const itemFields = {
  itemId: ProjectWorkBoardId,
  x: Coordinate,
  y: Coordinate,
  w: Size,
  h: Size,
  text: ItemText,
  /** The task this item stands for; the board shows that task's state on it. */
  taskId: Schema.optionalKey(ProjectWorkTaskId),
};

export const ProjectWorkBoardItem = Schema.Struct({
  ...itemFields,
  kind: ProjectWorkBoardItemKind,
  color: ProjectWorkBoardColor,
});
export type ProjectWorkBoardItem = typeof ProjectWorkBoardItem.Type;

export const ProjectWorkBoardLink = Schema.Struct({
  linkId: ProjectWorkBoardId,
  from: ProjectWorkBoardId,
  to: ProjectWorkBoardId,
  label: Schema.optionalKey(LinkLabel),
});
export type ProjectWorkBoardLink = typeof ProjectWorkBoardLink.Type;

/** Removing an item also removes the links that touch it. */
export const ProjectWorkBoardOp = Schema.Union([
  Schema.Struct({ op: Schema.Literal("put-item"), item: ProjectWorkBoardItem }),
  Schema.Struct({ op: Schema.Literal("remove-item"), itemId: ProjectWorkBoardId }),
  Schema.Struct({ op: Schema.Literal("put-link"), link: ProjectWorkBoardLink }),
  Schema.Struct({ op: Schema.Literal("remove-link"), linkId: ProjectWorkBoardId }),
]);
export type ProjectWorkBoardOp = typeof ProjectWorkBoardOp.Type;

export const ProjectWorkBoardOps = Schema.Array(ProjectWorkBoardOp).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(PROJECT_WORK_BOARD_MAX_OPS),
);

/** Read-only superset: kinds and colors from a newer server still decode and render plainly. */
const ReadToken = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
export const ProjectWorkBoardItemRead = Schema.Struct({
  ...itemFields,
  kind: ReadToken,
  color: ReadToken,
  updatedAt: IsoDateTime,
});
export type ProjectWorkBoardItemRead = typeof ProjectWorkBoardItemRead.Type;

export const ProjectWorkBoardRead = Schema.Struct({
  projectId: ProjectId,
  revision: NonNegativeInt,
  items: Schema.Array(ProjectWorkBoardItemRead).check(
    Schema.isMaxLength(PROJECT_WORK_BOARD_MAX_ITEMS),
  ),
  links: Schema.Array(ProjectWorkBoardLink).check(Schema.isMaxLength(PROJECT_WORK_BOARD_MAX_LINKS)),
});
export type ProjectWorkBoardRead = typeof ProjectWorkBoardRead.Type;
