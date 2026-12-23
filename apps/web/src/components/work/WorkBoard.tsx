import { asProjectWorkTask, type ProjectWorkScope } from "@xcode/client-runtime/project-work";
import {
  ProjectWorkBoardColor,
  ProjectWorkBoardItemKind,
  ProjectWorkTaskId,
  type ProjectWorkBoardItem,
  type ProjectWorkBoardItemRead,
  type ProjectWorkBoardLink,
  type ProjectWorkBoardOp,
  type ProjectWorkBoardRead,
  type ProjectWorkTaskRead,
} from "@xcode/contracts";
import {
  CircleIcon,
  DiamondIcon,
  FrameIcon,
  MaximizeIcon,
  MinusIcon,
  MousePointer2Icon,
  PlusIcon,
  RectangleHorizontalIcon,
  SplineIcon,
  StickyNoteIcon,
  TableIcon,
  Trash2Icon,
  TypeIcon,
} from "lucide-react";
import * as Schema from "effect/Schema";
import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { T, useGT, useMessages } from "gt-react";

import { cn, randomUUID } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkFormStatus, WorkMeta, WorkPaneHeading } from "./WorkLayout";
import { WorkMemberAvatar } from "./WorkMemberAvatar";
import { WorkNotice } from "./WorkNotice";
import { WorkStatusGlyph } from "./WorkStatus";
import { useWorkRead, workWriteBlockedReason } from "./useWorkRead";
import { useWorkPage } from "./useWorkRecords";
import { useWorkTeamRoster } from "./useWorkTeamRoster";
import type { WorkWriter } from "./useWorkWriter";
import { workStateLabel } from "./workModel";
import { newCommandId } from "./workTaskSurface";

type Tool = "select" | "link" | ProjectWorkBoardItemKind;
type Camera = { readonly x: number; readonly y: number; readonly zoom: number };
type Selection = { readonly type: "item" | "link"; readonly id: string } | null;
type Drag =
  | {
      readonly mode: "pan";
      readonly startX: number;
      readonly startY: number;
      readonly from: Camera;
    }
  | {
      readonly mode: "move" | "resize";
      readonly id: string;
      readonly startX: number;
      readonly startY: number;
      readonly dx: number;
      readonly dy: number;
    };

const GRID = 8;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2;
const snap = (value: number) => Math.round(value / GRID) * GRID;
const clampZoom = (zoom: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

const DEFAULTS: Record<
  ProjectWorkBoardItemKind,
  { readonly w: number; readonly h: number; readonly color: ProjectWorkBoardColor }
> = {
  note: { w: 176, h: 136, color: "yellow" },
  step: { w: 176, h: 56, color: "neutral" },
  choice: { w: 160, h: 96, color: "neutral" },
  terminal: { w: 176, h: 56, color: "blue" },
  table: { w: 232, h: 160, color: "neutral" },
  text: { w: 320, h: 64, color: "neutral" },
  frame: { w: 480, h: 320, color: "neutral" },
};

const COLORS: ReadonlyArray<ProjectWorkBoardColor> = [
  "neutral",
  "yellow",
  "green",
  "blue",
  "purple",
  "pink",
  "orange",
];

/** Fill and edge per color, from the app's own tokens. */
const SURFACE: Record<string, string> = {
  neutral: "border-border bg-card",
  yellow: "border-warning/40 bg-warning/16",
  green: "border-success/40 bg-success/16",
  blue: "border-info/40 bg-info/16",
  purple: "border-primary/40 bg-primary/16",
  pink: "border-destructive/40 bg-destructive/16",
  orange: "border-warning/60 bg-warning/32",
};
const SWATCH: Record<string, string> = {
  neutral: "bg-muted-foreground",
  yellow: "bg-warning",
  green: "bg-success",
  blue: "bg-info",
  purple: "bg-primary",
  pink: "bg-destructive",
  orange: "bg-warning/60",
};
const CHOICE_FILL: Record<string, string> = {
  neutral: "fill-card stroke-border",
  yellow: "fill-warning/16 stroke-warning/40",
  green: "fill-success/16 stroke-success/40",
  blue: "fill-info/16 stroke-info/40",
  purple: "fill-primary/16 stroke-primary/40",
  pink: "fill-destructive/16 stroke-destructive/40",
  orange: "fill-warning/32 stroke-warning/60",
};

/** The client's copy of the server rule, lenient: a dangling link is dropped, never thrown. */
function applyOps(
  board: Pick<ProjectWorkBoardRead, "items" | "links">,
  ops: ReadonlyArray<ProjectWorkBoardOp>,
) {
  const items = new Map(board.items.map((item) => [item.itemId, item]));
  const links = new Map(board.links.map((link) => [link.linkId, link]));
  for (const op of ops) {
    if (op.op === "put-item")
      items.set(op.item.itemId, {
        ...op.item,
        updatedAt: items.get(op.item.itemId)?.updatedAt ?? "",
      });
    else if (op.op === "remove-item") items.delete(op.itemId);
    else if (op.op === "put-link") links.set(op.link.linkId, op.link);
    else links.delete(op.linkId);
  }
  return {
    items: [...items.values()],
    links: [...links.values()].filter((link) => items.has(link.from) && items.has(link.to)),
  };
}

/** Where the line from an item's center toward a point leaves its shape. */
function edgePoint(item: ProjectWorkBoardItemRead, toward: { x: number; y: number }) {
  const cx = item.x + item.w / 2;
  const cy = item.y + item.h / 2;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const across = Math.abs(dx) / (item.w / 2);
  const down = Math.abs(dy) / (item.h / 2);
  const scale = 1 / (item.kind === "choice" ? across + down : Math.max(across, down));
  return { x: cx + dx * scale, y: cy + dy * scale };
}

const isKind = Schema.is(ProjectWorkBoardItemKind);
const isColor = Schema.is(ProjectWorkBoardColor);

/** A kind or color from a newer server is saved back as the closest one this client knows. */
const toEditable = (item: ProjectWorkBoardItemRead): ProjectWorkBoardItem => {
  const { updatedAt: _updatedAt, kind, color, ...rest } = item;
  return { ...rest, kind: isKind(kind) ? kind : "step", color: isColor(color) ? color : "neutral" };
};

/** The project whiteboard: notes, flowchart shapes and links, saved as Work so every client sees it. */
export function WorkBoard({
  scope,
  writer,
  onOpenTask,
}: {
  readonly scope: ProjectWorkScope;
  readonly writer: WorkWriter;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const view = useWorkRead(scope.environmentId, {
    projectId: scope.projectId,
    operation: "board",
  });
  const board = view.special?.operation === "board" ? view.special.value : null;
  if (board === null)
    return (
      <div className="px-6 py-5">
        {view.status !== "ready" ? (
          <WorkNotice view={view} subject="the board" />
        ) : (
          <WorkMeta>
            <T>This server sent a board this client can't read.</T>
          </WorkMeta>
        )}
      </div>
    );
  return (
    <BoardCanvas
      scope={scope}
      board={board}
      blocked={workWriteBlockedReason(view, writer.canWrite)}
      writer={writer}
      onOpenTask={onOpenTask}
    />
  );
}

function BoardCanvas({
  scope,
  board,
  blocked,
  writer,
  onOpenTask,
}: {
  readonly scope: ProjectWorkScope;
  readonly board: ProjectWorkBoardRead;
  readonly blocked: string | null;
  readonly writer: WorkWriter;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const [camera, setCamera] = useState<Camera>({ x: 96, y: 72, zoom: 1 });
  const [tool, setTool] = useState<Tool>("select");
  const [selection, setSelection] = useState<Selection>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [linkFrom, setLinkFrom] = useState<string | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  // Edits shown before the server read includes them; dropped once a newer revision arrives.
  const [pending, setPending] = useState<
    ReadonlyArray<{
      readonly id: number;
      readonly ops: ReadonlyArray<ProjectWorkBoardOp>;
      readonly sentAt: number | null;
    }>
  >([]);
  const queue = useRef<
    Array<{ readonly id: number; readonly ops: ReadonlyArray<ProjectWorkBoardOp> }>
  >([]);
  const nextId = useRef(0);
  const sending = useRef(false);
  const viewport = useRef<HTMLDivElement | null>(null);
  const details = useRef<HTMLElement | null>(null);

  const tasksPage = useWorkPage(
    scope.environmentId,
    { projectId: scope.projectId, operation: "tasks" },
    64,
  );
  const tasks = (tasksPage.view.page?.items ?? []).flatMap((entry): ProjectWorkTaskRead[] => {
    const task = asProjectWorkTask(entry.value);
    return task === null ? [] : [task];
  });
  const taskById = new Map(tasks.map((task) => [task.taskId as string, task]));
  const { roster } = useWorkTeamRoster(scope);

  const live = pending.filter((entry) => entry.sentAt === null || board.revision <= entry.sentAt);
  const shown = applyOps(
    board,
    live.flatMap((entry) => entry.ops),
  );
  const byId = new Map(shown.items.map((item) => [item.itemId, item]));
  const placed = (item: ProjectWorkBoardItemRead): ProjectWorkBoardItemRead => {
    if (drag === null || drag.mode === "pan" || drag.id !== item.itemId) return item;
    return drag.mode === "move"
      ? { ...item, x: snap(item.x + drag.dx), y: snap(item.y + drag.dy) }
      : {
          ...item,
          w: Math.max(48, snap(item.w + drag.dx)),
          h: Math.max(32, snap(item.h + drag.dy)),
        };
  };
  const items = shown.items.map(placed);
  const placedById = new Map(items.map((item) => [item.itemId, item]));
  const ordered = [
    ...items.filter((item) => item.kind === "frame"),
    ...items.filter((item) => item.kind !== "frame"),
  ];

  const flush = async () => {
    if (sending.current || queue.current.length === 0) return;
    const batch: Array<{ id: number; ops: ReadonlyArray<ProjectWorkBoardOp> }> = [];
    let count = 0;
    while (queue.current.length > 0 && count + queue.current[0]!.ops.length <= 64) {
      const next = queue.current.shift()!;
      batch.push(next);
      count += next.ops.length;
    }
    if (batch.length === 0) batch.push(queue.current.shift()!);
    const ids = new Set(batch.map((entry) => entry.id));
    const revision = board.revision;
    const selected = { ...scope, revision, taskRevision: 0 };
    sending.current = true;
    setPending((current) =>
      current.map((entry) => (ids.has(entry.id) ? { ...entry, sentAt: revision } : entry)),
    );
    const sent = await writer.submit("board", selected, selected, {
      type: "project-work.board.apply",
      commandId: newCommandId(),
      projectId: scope.projectId,
      ops: batch.flatMap((entry) => entry.ops),
      appliedAt: new Date().toISOString(),
    });
    sending.current = false;
    if (!sent) setPending((current) => current.filter((entry) => !ids.has(entry.id)));
    void flush();
  };

  const edit = (ops: ReadonlyArray<ProjectWorkBoardOp>) => {
    if (blocked !== null || ops.length === 0) return;
    const id = nextId.current++;
    const revision = board.revision;
    setPending((current) => [
      ...current.filter((entry) => entry.sentAt === null || revision <= entry.sentAt),
      { id, ops, sentAt: null },
    ]);
    queue.current.push({ id, ops });
    void flush();
  };

  const toWorld = (clientX: number, clientY: number) => {
    const rect = viewport.current?.getBoundingClientRect();
    return {
      x: (clientX - (rect?.left ?? 0) - camera.x) / camera.zoom,
      y: (clientY - (rect?.top ?? 0) - camera.y) / camera.zoom,
    };
  };

  const removeSelected = () => {
    if (selection === null) return;
    edit(
      selection.type === "item"
        ? [{ op: "remove-item", itemId: selection.id }]
        : [{ op: "remove-link", linkId: selection.id }],
    );
    setSelection(null);
  };

  const zoomBy = (factor: number) =>
    setCamera((current) => {
      const rect = viewport.current?.getBoundingClientRect();
      const cx = (rect?.width ?? 0) / 2;
      const cy = (rect?.height ?? 0) / 2;
      const zoom = clampZoom(current.zoom * factor);
      return {
        zoom,
        x: cx - ((cx - current.x) / current.zoom) * zoom,
        y: cy - ((cy - current.y) / current.zoom) * zoom,
      };
    });

  const fit = () => {
    const rect = viewport.current?.getBoundingClientRect();
    if (rect === undefined || items.length === 0) {
      setCamera({ x: 96, y: 72, zoom: 1 });
      return;
    }
    const minX = Math.min(...items.map((item) => item.x));
    const minY = Math.min(...items.map((item) => item.y));
    const maxX = Math.max(...items.map((item) => item.x + item.w));
    const maxY = Math.max(...items.map((item) => item.y + item.h));
    // The tools and the details panel float over the canvas; the board fits between them.
    const left = 64;
    const width = rect.width - left - (details.current?.offsetWidth ?? 0);
    const zoom = clampZoom(
      Math.min((width - 64) / (maxX - minX || 1), (rect.height - 160) / (maxY - minY || 1), 1),
    );
    setCamera({
      zoom,
      x: left + (width - (maxX - minX) * zoom) / 2 - minX * zoom,
      y: (rect.height - (maxY - minY) * zoom) / 2 - minY * zoom,
    });
  };

  const onBackgroundDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    viewport.current?.focus();
    if (tool !== "select" && tool !== "link") {
      // Keeps the browser from moving focus off the new item's editor after it mounts.
      event.preventDefault();
      const at = toWorld(event.clientX, event.clientY);
      const size = DEFAULTS[tool];
      const itemId = randomUUID();
      edit([
        {
          op: "put-item",
          item: {
            itemId,
            kind: tool,
            x: snap(at.x - size.w / 2),
            y: snap(at.y - size.h / 2),
            w: size.w,
            h: size.h,
            text: "",
            color: size.color,
          },
        },
      ]);
      setTool("select");
      setSelection({ type: "item", id: itemId });
      setEditing(itemId);
      return;
    }
    setSelection(null);
    setEditing(null);
    setLinkFrom(null);
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ mode: "pan", startX: event.clientX, startY: event.clientY, from: camera });
  };

  const onItemDown = (
    event: ReactPointerEvent<HTMLElement>,
    item: ProjectWorkBoardItemRead,
    mode: "move" | "resize",
  ) => {
    if (event.button !== 0 || editing === item.itemId) return;
    event.stopPropagation();
    viewport.current?.focus();
    if (tool === "link") {
      if (linkFrom === null) setLinkFrom(item.itemId);
      else if (linkFrom !== item.itemId) {
        edit([{ op: "put-link", link: { linkId: randomUUID(), from: linkFrom, to: item.itemId } }]);
        setLinkFrom(null);
        setTool("select");
      }
      return;
    }
    setSelection({ type: "item", id: item.itemId });
    if (blocked !== null) return;
    viewport.current?.setPointerCapture(event.pointerId);
    setDrag({ mode, id: item.itemId, startX: event.clientX, startY: event.clientY, dx: 0, dy: 0 });
  };

  const onMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag === null) return;
    if (drag.mode === "pan") {
      setCamera({
        ...drag.from,
        x: drag.from.x + event.clientX - drag.startX,
        y: drag.from.y + event.clientY - drag.startY,
      });
      return;
    }
    setDrag({
      ...drag,
      dx: (event.clientX - drag.startX) / camera.zoom,
      dy: (event.clientY - drag.startY) / camera.zoom,
    });
  };

  const onUp = () => {
    if (drag !== null && drag.mode !== "pan" && Math.hypot(drag.dx, drag.dy) > 2) {
      const before = byId.get(drag.id);
      const after = placedById.get(drag.id);
      if (before !== undefined && after !== undefined)
        edit([{ op: "put-item", item: toEditable(after) }]);
    }
    setDrag(null);
  };

  const selectedItem = selection?.type === "item" ? placedById.get(selection.id) : undefined;
  const selectedLink =
    selection?.type === "link"
      ? shown.links.find((link) => link.linkId === selection.id)
      : undefined;
  // Several items can stand for one task; it is listed once.
  const linkedTasks = [
    ...new Map(
      items.flatMap((item) =>
        item.taskId === undefined
          ? []
          : [[item.taskId as string, { item, task: taskById.get(item.taskId) }] as const],
      ),
    ).values(),
  ];

  const tools: ReadonlyArray<{
    readonly id: Tool;
    readonly label: string;
    readonly icon: typeof CircleIcon;
  }> = [
    { id: "select", label: gt("Select and move"), icon: MousePointer2Icon },
    { id: "note", label: gt("Sticky note"), icon: StickyNoteIcon },
    { id: "step", label: gt("Step"), icon: RectangleHorizontalIcon },
    { id: "choice", label: gt("Decision"), icon: DiamondIcon },
    { id: "terminal", label: gt("Start or end"), icon: CircleIcon },
    { id: "table", label: gt("Table"), icon: TableIcon },
    { id: "text", label: gt("Text"), icon: TypeIcon },
    { id: "frame", label: gt("Section"), icon: FrameIcon },
    { id: "link", label: gt("Connect two items"), icon: SplineIcon },
  ];

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <div
        ref={(element) => {
          viewport.current = element;
          if (!element) return;
          // Native and non-passive, so pinch and ctrl+wheel zoom the board, not the page.
          const onWheel = (event: WheelEvent) => {
            event.preventDefault();
            const rect = element.getBoundingClientRect();
            const px = event.clientX - rect.left;
            const py = event.clientY - rect.top;
            setCamera((current) => {
              if (!event.ctrlKey && !event.metaKey)
                return { ...current, x: current.x - event.deltaX, y: current.y - event.deltaY };
              const zoom = clampZoom(current.zoom * Math.exp(-event.deltaY / 400));
              return {
                zoom,
                x: px - ((px - current.x) / current.zoom) * zoom,
                y: py - ((py - current.y) / current.zoom) * zoom,
              };
            });
          };
          element.addEventListener("wheel", onWheel, { passive: false });
          return () => element.removeEventListener("wheel", onWheel);
        }}
        role="application"
        aria-label={gt("Project board")}
        aria-roledescription={gt("whiteboard")}
        tabIndex={0}
        className={cn(
          "relative min-h-0 min-w-0 flex-1 touch-none overflow-hidden outline-none select-none",
          tool === "select"
            ? drag?.mode === "pan"
              ? "cursor-grabbing"
              : "cursor-grab"
            : "cursor-crosshair",
        )}
        style={{
          backgroundImage: "radial-gradient(var(--color-border) 1px, transparent 1px)",
          backgroundSize: `${24 * camera.zoom}px ${24 * camera.zoom}px`,
          backgroundPosition: `${camera.x}px ${camera.y}px`,
        }}
        onPointerDown={onBackgroundDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={() => setDrag(null)}
        onKeyDown={(event) => {
          if (editing !== null) return;
          if ((event.key === "Delete" || event.key === "Backspace") && selection !== null) {
            event.preventDefault();
            removeSelected();
          } else if (event.key === "Escape") {
            setSelection(null);
            setLinkFrom(null);
            setTool("select");
          } else if (event.key === "Enter" && selection?.type === "item") {
            event.preventDefault();
            setEditing(selection.id);
          }
        }}
      >
        <div
          className="absolute top-0 left-0 origin-top-left"
          style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})` }}
        >
          <svg
            aria-hidden="true"
            className="absolute top-0 left-0 overflow-visible"
            width={1}
            height={1}
          >
            <defs>
              <marker
                id="board-arrow"
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="8"
                markerHeight="8"
                orient="auto"
              >
                <path d="M0,0 L8,4 L0,8 z" className="fill-muted-foreground" />
              </marker>
            </defs>
            {shown.links.map((link) => {
              const from = placedById.get(link.from);
              const to = placedById.get(link.to);
              if (from === undefined || to === undefined) return null;
              const start = edgePoint(from, { x: to.x + to.w / 2, y: to.y + to.h / 2 });
              const end = edgePoint(to, { x: from.x + from.w / 2, y: from.y + from.h / 2 });
              const active = selection?.type === "link" && selection.id === link.linkId;
              return (
                <g key={link.linkId}>
                  <line
                    x1={start.x}
                    y1={start.y}
                    x2={end.x}
                    y2={end.y}
                    strokeWidth={12}
                    className="pointer-events-auto cursor-pointer stroke-transparent"
                    onPointerDown={(event) => {
                      event.stopPropagation();
                      viewport.current?.focus();
                      setSelection({ type: "link", id: link.linkId });
                    }}
                  />
                  <line
                    x1={start.x}
                    y1={start.y}
                    x2={end.x}
                    y2={end.y}
                    strokeWidth={active ? 2 : 1.25}
                    markerEnd="url(#board-arrow)"
                    className={cn(
                      "pointer-events-none",
                      active ? "stroke-primary" : "stroke-muted-foreground",
                    )}
                  />
                </g>
              );
            })}
          </svg>
          {ordered.map((item) => (
            <BoardItem
              key={item.itemId}
              item={item}
              task={item.taskId === undefined ? undefined : taskById.get(item.taskId)}
              selected={selection?.type === "item" && selection.id === item.itemId}
              linking={linkFrom === item.itemId}
              editing={editing === item.itemId}
              onDown={(event, mode) => onItemDown(event, item, mode)}
              onEdit={() => blocked === null && setEditing(item.itemId)}
              onCommit={(text) => {
                setEditing(null);
                if (text !== item.text)
                  edit([{ op: "put-item", item: { ...toEditable(item), text } }]);
              }}
            />
          ))}
          {shown.links.map((link) => {
            if (link.label === undefined) return null;
            const from = placedById.get(link.from);
            const to = placedById.get(link.to);
            if (from === undefined || to === undefined) return null;
            return (
              <span
                key={link.linkId}
                className="pointer-events-none absolute -translate-1/2 rounded-sm bg-background px-1 text-2xs whitespace-nowrap text-muted-foreground"
                style={{
                  left: (from.x + from.w / 2 + to.x + to.w / 2) / 2,
                  top: (from.y + from.h / 2 + to.y + to.h / 2) / 2,
                }}
              >
                {link.label}
              </span>
            );
          })}
        </div>
        {items.length === 0 ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
            <div className="flex max-w-sm flex-col items-center gap-1 text-center">
              <p className="text-sm font-medium">
                <T>An empty board</T>
              </p>
              <WorkMeta>
                <T>
                  Pick a note or a shape on the left, then click the board. Agents can draw here
                  too.
                </T>
              </WorkMeta>
            </div>
          </div>
        ) : null}
      </div>

      <div
        role="toolbar"
        aria-label={gt("Board tools")}
        aria-orientation="vertical"
        className="absolute top-1/2 left-3 flex -translate-y-1/2 flex-col gap-0.5 rounded-xl border border-border/70 bg-popover p-1 shadow-md"
      >
        {tools.map(({ id, label, icon: Icon }) => (
          <Tooltip key={id}>
            <TooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant={tool === id ? "secondary" : "ghost"}
                  aria-label={label}
                  aria-pressed={tool === id}
                  disabled={id !== "select" && blocked !== null}
                  onClick={() => {
                    setTool(id);
                    setLinkFrom(null);
                    viewport.current?.focus();
                  }}
                />
              }
            >
              <Icon />
            </TooltipTrigger>
            <TooltipPopup side="right">{label}</TooltipPopup>
          </Tooltip>
        ))}
      </div>

      <div className="pointer-events-none absolute top-3 left-3 flex items-center gap-2 rounded-lg border border-border/70 bg-popover px-3 py-1.5 shadow-sm">
        <span className="text-sm font-medium">
          <T>Board</T>
        </span>
        <WorkMeta>
          {gt(
            "{items, plural, one {{items} item} other {{items} items}} · {links, plural, one {{links} link} other {{links} links}}",
            { items: items.length, links: shown.links.length },
          )}
        </WorkMeta>
        {tool === "link" ? (
          <WorkMeta className="text-foreground">
            {linkFrom === null ? gt("Click the first item") : gt("Now click the item it leads to")}
          </WorkMeta>
        ) : tool !== "select" ? (
          <WorkMeta className="text-foreground">{gt("Click the board to place it")}</WorkMeta>
        ) : null}
      </div>

      <div className="absolute right-[calc(--spacing(80)+--spacing(3))] bottom-3 flex items-center gap-0.5 rounded-lg border border-border/70 bg-popover p-0.5 shadow-sm max-md:right-3">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={gt("Zoom out")}
          onClick={() => zoomBy(1 / 1.2)}
        >
          <MinusIcon />
        </Button>
        <span className="w-12 text-center text-xs tabular-nums">
          {Math.round(camera.zoom * 100)}%
        </span>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={gt("Zoom in")}
          onClick={() => zoomBy(1.2)}
        >
          <PlusIcon />
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label={gt("Fit to screen")} onClick={fit}>
          <MaximizeIcon />
        </Button>
      </div>

      <aside
        ref={details}
        aria-label={gt("Board details")}
        className="absolute top-3 right-3 bottom-3 flex w-80 flex-col gap-5 overflow-y-auto rounded-xl border border-border/70 bg-popover p-4 shadow-md max-md:hidden"
      >
        {selectedItem ? (
          <ItemInspector
            key={selectedItem.itemId}
            item={selectedItem}
            tasks={tasks}
            blocked={blocked}
            onChange={(item) => edit([{ op: "put-item", item }])}
            onRemove={removeSelected}
            onOpenTask={onOpenTask}
          />
        ) : selectedLink ? (
          <LinkInspector
            key={selectedLink.linkId}
            link={selectedLink}
            blocked={blocked}
            onChange={(link) => edit([{ op: "put-link", link }])}
            onRemove={removeSelected}
          />
        ) : (
          <>
            <section aria-label={gt("Tasks on this board")} className="flex min-w-0 flex-col gap-2">
              <WorkPaneHeading
                title={gt("Tasks on this board")}
                detail={linkedTasks.length > 0 ? String(linkedTasks.length) : undefined}
                level={3}
              />
              {linkedTasks.length === 0 ? (
                <WorkMeta>
                  <T>Select an item and link it to a task to track it here.</T>
                </WorkMeta>
              ) : (
                <ul className="flex min-w-0 flex-col gap-1">
                  {linkedTasks.map(({ item, task }) => (
                    <li key={item.itemId}>
                      <button
                        type="button"
                        className="-mx-2 flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        onClick={() =>
                          item.taskId !== undefined &&
                          onOpenTask(ProjectWorkTaskId.make(item.taskId))
                        }
                      >
                        <WorkStatusGlyph state={task?.state ?? "unknown"} />
                        <span className="min-w-0 flex-1 truncate">
                          {task?.title ?? (item.text || gt("Task"))}
                        </span>
                        {task ? (
                          <WorkMeta className="shrink-0">{m(workStateLabel(task.state))}</WorkMeta>
                        ) : null}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section
              aria-label={gt("Agents")}
              className="flex min-w-0 flex-col gap-2 border-t border-border/60 pt-4"
            >
              <WorkPaneHeading
                title={gt("Agents")}
                detail={roster.length > 0 ? String(roster.length) : undefined}
                level={3}
              />
              {roster.length === 0 ? (
                <WorkMeta>
                  <T>No team yet. Agents on this project can read and edit the board.</T>
                </WorkMeta>
              ) : (
                <ul className="flex min-w-0 flex-col gap-2">
                  {roster.map((member) => (
                    <li key={member.recordId} className="flex min-w-0 items-center gap-2.5">
                      <WorkMemberAvatar member={member} />
                      <span className="min-w-0 flex-1 truncate text-sm">{member.name}</span>
                      <WorkMeta className="shrink-0">{m(member.activity.label)}</WorkMeta>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <WorkMeta className="border-t border-border/60 pt-4">
              <T>
                Drag to move, drag empty space to pan, ctrl or pinch to zoom. Double-click an item
                to write in it; Delete removes what's selected.
              </T>
            </WorkMeta>
          </>
        )}
        {blocked !== null ? <WorkFormStatus tone="muted" message={blocked} /> : null}
        <WorkFormStatus message={writer.failureFor("board")} />
      </aside>
    </div>
  );
}

function BoardItem({
  item,
  task,
  selected,
  linking,
  editing,
  onDown,
  onEdit,
  onCommit,
}: {
  readonly item: ProjectWorkBoardItemRead;
  readonly task: ProjectWorkTaskRead | undefined;
  readonly selected: boolean;
  readonly linking: boolean;
  readonly editing: boolean;
  readonly onDown: (event: ReactPointerEvent<HTMLElement>, mode: "move" | "resize") => void;
  readonly onEdit: () => void;
  readonly onCommit: (text: string) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const lines = item.text.split("\n");
  const surface = SURFACE[item.color] ?? SURFACE.neutral;
  const shape =
    item.kind === "choice"
      ? "border-transparent"
      : item.kind === "text"
        ? "border-transparent"
        : item.kind === "terminal"
          ? cn("rounded-full border", surface)
          : item.kind === "frame"
            ? "rounded-xl border border-border/70 bg-card/40"
            : cn("rounded-lg border shadow-xs", surface);
  const body =
    item.kind === "table" ? (
      <div className="flex min-w-0 flex-col font-mono text-xs">
        <div className="truncate border-b border-border/60 px-2.5 py-1.5 font-semibold">
          {lines[0] || gt("Table")}
        </div>
        {lines.slice(1).map((line, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- rows are plain lines of one text field
          <div key={index} className="truncate px-2.5 py-0.5 text-muted-foreground">
            {line}
          </div>
        ))}
      </div>
    ) : item.kind === "frame" ? (
      <div className="flex min-w-0 flex-col gap-0.5 p-4">
        <span className="truncate text-lg font-semibold">{lines[0] || gt("Section")}</span>
        {lines.length > 1 ? (
          <span className="truncate text-xs text-muted-foreground">{lines.slice(1).join(" ")}</span>
        ) : null}
      </div>
    ) : item.kind === "text" ? (
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-xl font-semibold break-words">{lines[0]}</span>
        {lines.length > 1 ? (
          <span className="text-sm whitespace-pre-wrap break-words text-muted-foreground">
            {lines.slice(1).join("\n")}
          </span>
        ) : null}
      </div>
    ) : (
      <div
        className={cn(
          "flex h-full min-w-0 flex-col overflow-hidden text-sm whitespace-pre-wrap break-words",
          item.kind === "note"
            ? "items-start justify-start p-3"
            : "items-center justify-center p-2 text-center",
        )}
      >
        {item.text}
      </div>
    );
  return (
    <div
      role="button"
      tabIndex={-1}
      aria-label={item.text || item.kind}
      aria-pressed={selected}
      className={cn(
        "absolute",
        shape,
        item.kind === "frame" ? "" : "cursor-move",
        selected && "ring-2 ring-primary ring-inset",
        linking && "ring-2 ring-info ring-inset",
      )}
      style={{ left: item.x, top: item.y, width: item.w, height: item.h }}
      onPointerDown={(event) => onDown(event, "move")}
      onDoubleClick={(event) => {
        event.stopPropagation();
        onEdit();
      }}
    >
      {item.kind === "choice" ? (
        <svg aria-hidden="true" className="absolute inset-0" width={item.w} height={item.h}>
          <polygon
            points={`${item.w / 2},1 ${item.w - 1},${item.h / 2} ${item.w / 2},${item.h - 1} 1,${item.h / 2}`}
            strokeWidth={1}
            className={CHOICE_FILL[item.color] ?? CHOICE_FILL.neutral}
          />
        </svg>
      ) : null}
      <div className="relative h-full min-w-0">
        {editing ? (
          <textarea
            autoFocus
            aria-label={gt("Item text")}
            defaultValue={item.text}
            maxLength={2000}
            className="absolute inset-0 resize-none rounded-[inherit] bg-transparent p-2 text-sm outline-none"
            onPointerDown={(event) => event.stopPropagation()}
            onBlur={(event) => onCommit(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") onCommit(item.text);
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey))
                event.currentTarget.blur();
            }}
          />
        ) : (
          body
        )}
        {task ? (
          <span className="absolute -top-2.5 left-2 inline-flex max-w-[calc(100%-1rem)] items-center gap-1 rounded-full border border-border/70 bg-popover px-1.5 py-px text-2xs text-muted-foreground shadow-xs">
            <WorkStatusGlyph state={task.state} />
            <span className="truncate">{m(workStateLabel(task.state))}</span>
          </span>
        ) : null}
      </div>
      {selected && !editing ? (
        <span
          aria-hidden="true"
          className="absolute -right-1.5 -bottom-1.5 size-3 cursor-nwse-resize rounded-sm border border-primary bg-background"
          onPointerDown={(event) => onDown(event, "resize")}
        />
      ) : null}
    </div>
  );
}

function ItemInspector({
  item,
  tasks,
  blocked,
  onChange,
  onRemove,
  onOpenTask,
}: {
  readonly item: ProjectWorkBoardItemRead;
  readonly tasks: ReadonlyArray<ProjectWorkTaskRead>;
  readonly blocked: string | null;
  readonly onChange: (item: ProjectWorkBoardItem) => void;
  readonly onRemove: () => void;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
}) {
  const gt = useGT();
  const [text, setText] = useState(item.text);
  const editable = toEditable(item);
  const kindLabels: Record<string, string> = {
    note: gt("Sticky note"),
    step: gt("Step"),
    choice: gt("Decision"),
    terminal: gt("Start or end"),
    table: gt("Table"),
    text: gt("Text"),
    frame: gt("Section"),
  };
  const taskItems = {
    none: gt("No task"),
    ...Object.fromEntries(tasks.map((task) => [task.taskId, task.title])),
  };
  return (
    <section aria-label={gt("Selected item")} className="flex min-w-0 flex-col gap-4">
      <WorkPaneHeading
        title={kindLabels[item.kind] ?? item.kind}
        level={3}
        actions={
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt("Delete item")}
            disabled={blocked !== null}
            onClick={onRemove}
          >
            <Trash2Icon />
          </Button>
        }
      />
      <Textarea
        aria-label={gt("Item text")}
        size="sm"
        maxLength={2000}
        value={text}
        disabled={blocked !== null}
        placeholder={
          item.kind === "table" ? gt("Title, then one row per line") : gt("Write something")
        }
        onChange={(event) => setText(event.target.value)}
        onBlur={() => text !== item.text && onChange({ ...editable, text })}
      />
      <div className="flex min-w-0 flex-col gap-1.5">
        <WorkMeta>
          <T>Color</T>
        </WorkMeta>
        <div role="radiogroup" aria-label={gt("Color")} className="flex flex-wrap gap-1.5">
          {COLORS.map((color) => (
            <button
              key={color}
              type="button"
              role="radio"
              aria-checked={item.color === color}
              aria-label={color}
              disabled={blocked !== null}
              className={cn(
                "flex size-6 items-center justify-center rounded-full border outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                item.color === color ? "border-foreground" : "border-transparent",
              )}
              onClick={() => onChange({ ...editable, color })}
            >
              <span className={cn("size-4 rounded-full", SWATCH[color])} />
            </button>
          ))}
        </div>
      </div>
      <div className="flex min-w-0 flex-col gap-1.5">
        <WorkMeta>
          <T>Linked task</T>
        </WorkMeta>
        <Select
          value={item.taskId ?? "none"}
          items={taskItems}
          disabled={blocked !== null}
          onValueChange={(value) => {
            if (typeof value !== "string") return;
            const { taskId: _taskId, ...rest } = editable;
            onChange(value === "none" ? rest : { ...rest, taskId: ProjectWorkTaskId.make(value) });
          }}
        >
          <SelectTrigger aria-label={gt("Linked task")}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {Object.entries(taskItems).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {item.taskId !== undefined ? (
          <Button
            size="xs"
            variant="ghost"
            className="self-start"
            onClick={() =>
              item.taskId !== undefined && onOpenTask(ProjectWorkTaskId.make(item.taskId))
            }
          >
            <T>Open task</T>
          </Button>
        ) : null}
      </div>
    </section>
  );
}

function LinkInspector({
  link,
  blocked,
  onChange,
  onRemove,
}: {
  readonly link: ProjectWorkBoardLink;
  readonly blocked: string | null;
  readonly onChange: (link: ProjectWorkBoardLink) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const [label, setLabel] = useState(link.label ?? "");
  return (
    <section aria-label={gt("Selected link")} className="flex min-w-0 flex-col gap-4">
      <WorkPaneHeading
        title={gt("Link")}
        level={3}
        actions={
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt("Delete link")}
            disabled={blocked !== null}
            onClick={onRemove}
          >
            <Trash2Icon />
          </Button>
        }
      />
      <Input
        aria-label={gt("Link label")}
        maxLength={200}
        value={label}
        disabled={blocked !== null}
        placeholder={gt("Label, like yes or no")}
        onChange={(event) => setLabel(event.target.value)}
        onBlur={() => {
          const trimmed = label.trim();
          if (trimmed === (link.label ?? "")) return;
          const { label: _label, ...rest } = link;
          onChange(trimmed === "" ? rest : { ...rest, label: trimmed });
        }}
      />
    </section>
  );
}
