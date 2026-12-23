import type { ProjectWorkScope } from "@xcode/client-runtime/project-work";
import { layoutWorkGraph } from "@xcode/client-runtime/project-work-presentation";
import type {
  ProjectWorkGraphEdge,
  ProjectWorkGraphNode,
  ProjectWorkTaskId,
} from "@xcode/contracts";
import { useState } from "react";
import { T, useGT, Var } from "gt-react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkEmpty, WorkMeta, WorkSection } from "./WorkLayout";
import { WorkNotice } from "./WorkNotice";
import { WorkStatus } from "./WorkStatus";
import { useWorkRead } from "./useWorkRead";

const IMPACT_DEPTH = 3;

const KINDS = ["mission", "task", "decision", "knowledge"] as const;
const QUIET_EDGES = new Set(["includes", "parent-of", "learned"]);
const DASHED_EDGES = new Set(["relates-to", "duplicates", "supersedes", "continues"]);

/** Which way change flows along an edge: [source, affected], or null when it carries none. */
const flow = (edge: ProjectWorkGraphEdge): readonly [string, string] | null => {
  switch (edge.kind) {
    case "depends-on":
      return [edge.to, edge.from];
    case "blocks":
    case "learned":
      return [edge.from, edge.to];
    case "includes":
    case "parent-of":
      return [edge.to, edge.from];
    default:
      return null;
  }
};

/** Nodes reachable from `start` along `next`, with their hop count. */
function reach(start: string, next: ReadonlyMap<string, ReadonlyArray<string>>) {
  const hops = new Map<string, number>();
  let frontier = [start];
  for (let depth = 1; depth <= IMPACT_DEPTH && frontier.length > 0; depth++) {
    const following: Array<string> = [];
    for (const id of frontier)
      for (const neighbor of next.get(id) ?? [])
        if (neighbor !== start && !hops.has(neighbor)) {
          hops.set(neighbor, depth);
          following.push(neighbor);
        }
    frontier = following;
  }
  return hops;
}

function useGraphCopy() {
  const gt = useGT();
  const kind: Record<string, string> = {
    mission: gt("Missions"),
    task: gt("Tasks"),
    decision: gt("Decisions"),
    knowledge: gt("Knowledge"),
  };
  const singular: Record<string, string> = {
    mission: gt("Mission"),
    task: gt("Task"),
    decision: gt("Decision"),
    knowledge: gt("Knowledge"),
  };
  const edge: Record<string, string> = {
    includes: gt("in mission"),
    "parent-of": gt("subtask"),
    "depends-on": gt("depends on"),
    blocks: gt("blocks"),
    "relates-to": gt("relates to"),
    duplicates: gt("duplicates"),
    continues: gt("continues"),
    supersedes: gt("supersedes"),
    learned: gt("learned from"),
  };
  return {
    kind: (value: string) => kind[value] ?? value,
    singular: (value: string) => singular[value] ?? value,
    edge: (value: string) => edge[value] ?? value,
  };
}

const MARK_CLASS: Record<string, string> = {
  mission: "rounded-sm bg-primary",
  decision: "rotate-45 rounded-xs bg-warning",
  knowledge: "rounded-xs bg-success",
};
const TASK_TONE: Record<string, string> = {
  "in-progress": "bg-info",
  "in-review": "bg-warning",
  completed: "bg-success",
  failed: "bg-destructive",
  blocked: "bg-destructive",
};

function NodeMark({ node, size }: { readonly node: ProjectWorkGraphNode; readonly size: number }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block shrink-0",
        node.kind === "task"
          ? cn("rounded-full", TASK_TONE[node.state ?? ""] ?? "bg-muted-foreground")
          : (MARK_CLASS[node.kind] ?? "rounded-full bg-muted-foreground"),
      )}
      style={{ width: size, height: size }}
    />
  );
}

/** Missions, tasks, decisions and knowledge that link to each other, and what a change would reach. */
export function WorkGraph({
  scope,
  onOpenTask,
  onOpenKnowledge,
  onOpenRoadmap,
}: {
  readonly scope: ProjectWorkScope;
  readonly onOpenTask: (taskId: ProjectWorkTaskId) => void;
  readonly onOpenKnowledge: () => void;
  readonly onOpenRoadmap: () => void;
}) {
  const gt = useGT();
  const copy = useGraphCopy();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [hiddenKinds, setHiddenKinds] = useState<ReadonlySet<string>>(new Set());
  const [mode, setMode] = useState<"map" | "table">("map");
  const [highlight, setHighlight] = useState<"impact" | "prerequisites">("impact");
  const view = useWorkRead(scope.environmentId, {
    projectId: scope.projectId,
    operation: "graph",
  });
  const graph = view.special?.operation === "graph" ? view.special.value : null;
  if (graph === null)
    return (
      <div className="px-6 py-5">
        {view.status !== "ready" ? (
          <WorkNotice view={view} subject="the graph" />
        ) : (
          <WorkMeta>
            <T>This server sent a graph this client can't read.</T>
          </WorkMeta>
        )}
      </div>
    );
  if (graph.nodes.length === 0)
    return (
      <WorkSection title={gt("Graph")} className="px-6 py-5">
        <WorkEmpty
          title={gt("Nothing is linked yet")}
          detail={gt(
            "Add dependencies between tasks, group them into missions, or promote knowledge from a task to see how work connects.",
          )}
        />
      </WorkSection>
    );

  const nodes = graph.nodes.filter((node) => !hiddenKinds.has(node.kind));
  const visible = new Set(nodes.map((node) => node.id));
  const edges = graph.edges.filter((edge) => visible.has(edge.from) && visible.has(edge.to));
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const affects = new Map<string, Array<string>>();
  const needs = new Map<string, Array<string>>();
  for (const edge of graph.edges) {
    const direction = flow(edge);
    if (direction === null) continue;
    const [source, affected] = direction;
    affects.set(source, [...(affects.get(source) ?? []), affected]);
    needs.set(affected, [...(needs.get(affected) ?? []), source]);
  }
  const impactSize = new Map(graph.nodes.map((node) => [node.id, reach(node.id, affects).size]));
  const selected = selectedId === null ? null : (byId.get(selectedId) ?? null);
  const focus = hoverId ?? selected?.id ?? null;
  const lit =
    focus === null
      ? null
      : new Set([focus, ...reach(focus, highlight === "impact" ? affects : needs).keys()]);
  const needle = query.trim().toLowerCase();
  const matches =
    needle === ""
      ? null
      : new Set(
          nodes.filter((node) => node.label.toLowerCase().includes(needle)).map((node) => node.id),
        );
  const dimmed = (id: string) =>
    (lit !== null && !lit.has(id)) || (matches !== null && !matches.has(id));
  const open = (node: ProjectWorkGraphNode) => {
    if (node.kind === "task") onOpenTask(node.refId as ProjectWorkTaskId);
    else if (node.kind === "mission") onOpenRoadmap();
    else onOpenKnowledge();
  };
  const kindCounts = new Map(KINDS.map((kind) => [kind, 0]));
  for (const node of graph.nodes)
    kindCounts.set(node.kind as never, (kindCounts.get(node.kind as never) ?? 0) + 1);
  const taskStates = new Map<string, number>();
  for (const node of graph.nodes)
    if (node.kind === "task" && node.state)
      taskStates.set(node.state, (taskStates.get(node.state) ?? 0) + 1);
  const missionTasks = new Set(
    graph.edges.filter((edge) => edge.kind === "includes").map((edge) => edge.to),
  );
  const signals = [
    {
      label: gt("Blocked or failed"),
      ids: graph.nodes
        .filter(
          (node) => node.kind === "task" && (node.state === "blocked" || node.state === "failed"),
        )
        .map((node) => node.id),
    },
    {
      label: gt("Not in a mission"),
      ids: graph.nodes
        .filter((node) => node.kind === "task" && !missionTasks.has(node.id))
        .map((node) => node.id),
    },
    {
      label: gt("Wide impact"),
      ids: graph.nodes.filter((node) => (impactSize.get(node.id) ?? 0) >= 5).map((node) => node.id),
    },
  ];
  const links = edges.length;

  return (
    <div className="flex min-w-0 flex-1 flex-col @5xl/work:min-h-0 @5xl/work:flex-row">
      <aside className="flex w-full min-w-0 shrink-0 flex-col gap-5 border-b border-border/60 px-4 py-4 @5xl/work:w-56 @5xl/work:overflow-y-auto @5xl/work:border-r @5xl/work:border-b-0">
        <Input
          size="sm"
          type="search"
          aria-label={gt("Find an item")}
          placeholder={gt("Find an item")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <GraphGroup title={gt("Layers")}>
          {KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              aria-pressed={!hiddenKinds.has(kind)}
              className={cn(
                "flex min-w-0 items-center gap-2 rounded-md px-1 py-1 text-left text-sm outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                hiddenKinds.has(kind) && "text-muted-foreground/60",
              )}
              onClick={() => {
                const next = new Set(hiddenKinds);
                if (next.has(kind)) next.delete(kind);
                else next.add(kind);
                setHiddenKinds(next);
              }}
            >
              <span className={cn("flex", hiddenKinds.has(kind) && "opacity-30")}>
                <NodeMark node={{ id: kind, kind, refId: kind, label: kind }} size={8} />
              </span>
              <span className="min-w-0 flex-1 truncate">{copy.kind(kind)}</span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {kindCounts.get(kind) ?? 0}
              </span>
            </button>
          ))}
        </GraphGroup>
        {taskStates.size > 0 ? (
          <GraphGroup title={gt("Task states")}>
            {[...taskStates].map(([state, count]) => (
              <div key={state} className="flex min-w-0 items-center gap-2 px-1 py-0.5">
                <WorkStatus state={state} />
                <span className="ml-auto text-xs text-muted-foreground tabular-nums">{count}</span>
              </div>
            ))}
          </GraphGroup>
        ) : null}
        <GraphGroup title={gt("Signals")}>
          {signals.map((signal) => (
            <button
              key={signal.label}
              type="button"
              disabled={signal.ids.length === 0}
              className="flex min-w-0 items-center gap-2 rounded-md px-1 py-1 text-left text-sm outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:text-muted-foreground"
              onClick={() => {
                setSelectedId(signal.ids[0] ?? null);
                setQuery("");
              }}
            >
              <span className="min-w-0 flex-1 truncate">{signal.label}</span>
              <span
                className={cn(
                  "text-xs tabular-nums",
                  signal.ids.length > 0 ? "text-warning-foreground" : "text-muted-foreground",
                )}
              >
                {signal.ids.length}
              </span>
            </button>
          ))}
        </GraphGroup>
      </aside>

      <section
        aria-label={gt("Graph")}
        className="flex min-h-[32rem] min-w-0 flex-1 flex-col gap-3 px-5 py-4 @5xl/work:min-h-0"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ToggleGroup
            aria-label={gt("Graph view")}
            value={[mode]}
            onValueChange={(next) => {
              if (next[0] === "map" || next[0] === "table") setMode(next[0]);
            }}
          >
            <Toggle value="map">
              <T>Map</T>
            </Toggle>
            <Toggle value="table">
              <T>Table</T>
            </Toggle>
          </ToggleGroup>
          <ToggleGroup
            aria-label={gt("Highlight")}
            value={[highlight]}
            onValueChange={(next) => {
              if (next[0] === "impact" || next[0] === "prerequisites") setHighlight(next[0]);
            }}
          >
            <Toggle value="impact">
              <T>Highlight impact</T>
            </Toggle>
            <Toggle value="prerequisites">
              <T>Prerequisites</T>
            </Toggle>
          </ToggleGroup>
          <WorkMeta className="ml-auto">
            {gt(
              "{items, plural, one {{items} item} other {{items} items}} · {links, plural, one {{links} link} other {{links} links}}",
              { items: nodes.length, links },
            )}
            {graph.hidden > 0
              ? ` · ${gt(
                  "{count, plural, one {{count} unlinked item hidden} other {{count} unlinked items hidden}}",
                  { count: graph.hidden },
                )}`
              : null}
          </WorkMeta>
        </div>
        {mode === "map" ? (
          <GraphMap
            nodes={nodes}
            edges={edges}
            selectedId={selected?.id ?? null}
            dimmed={dimmed}
            lit={lit}
            onSelect={setSelectedId}
            onHover={setHoverId}
          />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>
                  <T>Item</T>
                </TableHead>
                <TableHead>
                  <T>Kind</T>
                </TableHead>
                <TableHead>
                  <T>Needs</T>
                </TableHead>
                <TableHead>
                  <T>Impact</T>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {nodes
                .filter((node) => matches === null || matches.has(node.id))
                .toSorted((a, b) => (impactSize.get(b.id) ?? 0) - (impactSize.get(a.id) ?? 0))
                .map((node) => (
                  <TableRow
                    key={node.id}
                    data-state={node.id === selected?.id ? "selected" : undefined}
                  >
                    <TableCell>
                      <button
                        type="button"
                        className="flex min-w-0 max-w-96 items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        onClick={() => setSelectedId(node.id)}
                      >
                        <NodeMark node={node} size={8} />
                        <span className="truncate">{node.label}</span>
                      </button>
                    </TableCell>
                    <TableCell>
                      <span className="text-muted-foreground">{copy.singular(node.kind)}</span>
                    </TableCell>
                    <TableCell>
                      <span className="tabular-nums">{needs.get(node.id)?.length ?? 0}</span>
                    </TableCell>
                    <TableCell>
                      <span className="tabular-nums">{impactSize.get(node.id) ?? 0}</span>
                    </TableCell>
                  </TableRow>
                ))}
            </TableBody>
          </Table>
        )}
      </section>

      <aside className="flex w-full min-w-0 shrink-0 flex-col gap-5 border-t border-border/60 px-5 py-4 @5xl/work:w-80 @5xl/work:overflow-y-auto @5xl/work:border-t-0 @5xl/work:border-l">
        {selected ? (
          <GraphDetail
            node={selected}
            byId={byId}
            edges={graph.edges}
            affects={affects}
            needs={needs}
            onSelect={setSelectedId}
            onOpen={() => open(selected)}
          />
        ) : (
          <GraphGroup title={gt("Most depended on")}>
            <WorkMeta className="px-1 pb-1">
              <T>Select an item to see what a change to it would reach.</T>
            </WorkMeta>
            {graph.nodes
              .filter((node) => (impactSize.get(node.id) ?? 0) > 0)
              .toSorted((a, b) => (impactSize.get(b.id) ?? 0) - (impactSize.get(a.id) ?? 0))
              .slice(0, 6)
              .map((node) => (
                <GraphNodeLink
                  key={node.id}
                  node={node}
                  meta={gt("{count} affected", { count: impactSize.get(node.id) ?? 0 })}
                  onSelect={setSelectedId}
                />
              ))}
          </GraphGroup>
        )}
      </aside>
    </div>
  );
}

function GraphGroup({
  title,
  children,
}: {
  readonly title: string;
  readonly children: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <h3 className="px-1 pb-1 text-xs font-medium text-muted-foreground">{title}</h3>
      {children}
    </div>
  );
}

function GraphNodeLink({
  node,
  meta,
  onSelect,
}: {
  readonly node: ProjectWorkGraphNode;
  readonly meta: string;
  readonly onSelect: (id: string) => void;
}) {
  return (
    <button
      type="button"
      className="flex min-w-0 items-center gap-2 rounded-md px-1 py-1 text-left outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      onClick={() => onSelect(node.id)}
    >
      <NodeMark node={node} size={7} />
      <span className="min-w-0 flex-1 truncate text-xs">{node.label}</span>
      <span className="shrink-0 text-xs text-muted-foreground">{meta}</span>
    </button>
  );
}

function GraphMap({
  nodes,
  edges,
  selectedId,
  dimmed,
  lit,
  onSelect,
  onHover,
}: {
  readonly nodes: ReadonlyArray<ProjectWorkGraphNode>;
  readonly edges: ReadonlyArray<ProjectWorkGraphEdge>;
  readonly selectedId: string | null;
  readonly dimmed: (id: string) => boolean;
  readonly lit: ReadonlySet<string> | null;
  readonly onSelect: (id: string | null) => void;
  readonly onHover: (id: string | null) => void;
}) {
  const layout = layoutWorkGraph(nodes, edges);
  const degree = new Map<string, number>();
  for (const edge of edges) {
    degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1);
    degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1);
  }
  const size = (id: string) => 8 + Math.min(8, (degree.get(id) ?? 0) * 2);
  return (
    <div className="flex min-h-0 flex-1 overflow-auto">
      <div
        className="relative flex-1"
        style={{ minWidth: layout.minWidth, minHeight: layout.minHeight }}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 1 1"
          preserveAspectRatio="none"
          className="absolute inset-0 size-full"
        >
          {edges.map((edge) => {
            const a = layout.points.get(edge.from);
            const b = layout.points.get(edge.to);
            if (a === undefined || b === undefined) return null;
            const on = lit !== null && lit.has(edge.from) && lit.has(edge.to);
            return (
              <line
                key={`${edge.from}>${edge.kind}>${edge.to}`}
                x1={a.x}
                y1={a.y}
                x2={b.x}
                y2={b.y}
                vectorEffect="non-scaling-stroke"
                strokeWidth={on ? 1.5 : 1}
                strokeDasharray={DASHED_EDGES.has(edge.kind) ? "4 3" : undefined}
                className={cn(
                  on
                    ? "stroke-primary"
                    : QUIET_EDGES.has(edge.kind)
                      ? "stroke-border"
                      : "stroke-muted-foreground/60",
                  lit !== null && !on && "opacity-30",
                )}
              />
            );
          })}
        </svg>
        {nodes.map((node) => {
          const point = layout.points.get(node.id);
          if (point === undefined) return null;
          const mark = size(node.id);
          const isSelected = node.id === selectedId;
          return (
            <Tooltip key={node.id}>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    className={cn(
                      "absolute flex items-center gap-2 rounded-md pr-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      dimmed(node.id) && "opacity-30",
                    )}
                    style={{
                      left: `calc(${point.x * 100}% - ${mark / 2 + 3}px)`,
                      top: `calc(${point.y * 100}% - 12px)`,
                      height: 24,
                      maxWidth: 160,
                    }}
                    onPointerEnter={() => onHover(node.id)}
                    onPointerLeave={() => onHover(null)}
                    onFocus={() => onHover(node.id)}
                    onBlur={() => onHover(null)}
                    onClick={() => onSelect(isSelected ? null : node.id)}
                  />
                }
              >
                <span
                  className={cn(
                    "flex shrink-0 items-center justify-center rounded-full border border-dashed p-0.5",
                    isSelected ? "border-primary" : "border-transparent",
                  )}
                >
                  <NodeMark node={node} size={mark} />
                </span>
                <span
                  className={cn(
                    "min-w-0 truncate rounded-sm bg-background px-1 text-xs",
                    isSelected || node.kind === "mission"
                      ? "text-foreground"
                      : "text-foreground/80",
                    isSelected && "font-semibold",
                  )}
                >
                  {node.label}
                </span>
              </TooltipTrigger>
              <TooltipPopup>{node.label}</TooltipPopup>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );
}

function GraphDetail({
  node,
  byId,
  edges,
  affects,
  needs,
  onSelect,
  onOpen,
}: {
  readonly node: ProjectWorkGraphNode;
  readonly byId: ReadonlyMap<string, ProjectWorkGraphNode>;
  readonly edges: ReadonlyArray<ProjectWorkGraphEdge>;
  readonly affects: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly needs: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly onSelect: (id: string) => void;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const copy = useGraphCopy();
  const impact = [...reach(node.id, affects)];
  const prerequisites = [...reach(node.id, needs)];
  const depth = Math.max(0, ...impact.map(([, hops]) => hops));
  const related = edges.flatMap((edge) => {
    if (flow(edge) !== null) return [];
    const other = edge.from === node.id ? edge.to : edge.to === node.id ? edge.from : null;
    const target = other === null ? undefined : byId.get(other);
    return target ? [{ node: target, kind: edge.kind }] : [];
  });
  const hopsLabel = (hops: number) =>
    gt("{count, plural, one {{count} hop} other {{count} hops}}", { count: hops });
  const list = (entries: ReadonlyArray<readonly [string, number]>) =>
    entries
      .toSorted((a, b) => a[1] - b[1])
      .slice(0, 8)
      .flatMap(([id, hops]) => {
        const target = byId.get(id);
        return target
          ? [<GraphNodeLink key={id} node={target} meta={hopsLabel(hops)} onSelect={onSelect} />]
          : [];
      });
  return (
    <>
      <div className="flex min-w-0 flex-col gap-2">
        <span className="flex items-center gap-2 text-xs text-muted-foreground">
          <NodeMark node={node} size={8} />
          {copy.singular(node.kind)}
          {node.state ? <WorkStatus state={node.state} /> : null}
        </span>
        <h2 className="text-base font-semibold break-words">{node.label}</h2>
        <div>
          <Button size="xs" variant="outline" onClick={onOpen}>
            {node.kind === "task" ? (
              <T>Open task</T>
            ) : node.kind === "mission" ? (
              <T>Open roadmap</T>
            ) : (
              <T>Open knowledge</T>
            )}
          </Button>
        </div>
      </div>
      <GraphGroup
        title={
          impact.length === 0
            ? gt("Impact radius")
            : gt(
                "{count, plural, one {Impact radius · {count} item · {hops}} other {Impact radius · {count} items · {hops}}}",
                {
                  count: impact.length,
                  hops: hopsLabel(depth),
                },
              )
        }
      >
        {impact.length === 0 ? (
          <WorkMeta className="px-1">
            <T>Nothing else changes if this does.</T>
          </WorkMeta>
        ) : (
          list(impact)
        )}
      </GraphGroup>
      <GraphGroup title={gt("Needs first")}>
        {prerequisites.length === 0 ? (
          <WorkMeta className="px-1">
            <T>No prerequisites.</T>
          </WorkMeta>
        ) : (
          list(prerequisites)
        )}
      </GraphGroup>
      {related.length > 0 ? (
        <GraphGroup title={gt("Related")}>
          {related.slice(0, 8).map((entry) => (
            <GraphNodeLink
              key={`${entry.kind}:${entry.node.id}`}
              node={entry.node}
              meta={copy.edge(entry.kind)}
              onSelect={onSelect}
            />
          ))}
        </GraphGroup>
      ) : null}
      <WorkMeta className="px-1">
        <T>
          Impact follows dependencies, blockers, subtasks and missions up to{" "}
          <Var>{IMPACT_DEPTH}</Var> hops.
        </T>
      </WorkMeta>
    </>
  );
}
