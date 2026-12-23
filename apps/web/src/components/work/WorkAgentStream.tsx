import { workLiveLines, type WorkLiveLine } from "@xcode/client-runtime/state/work-live";
import { turnItemDetailRevision } from "@xcode/client-runtime/work-log/item-detail";
import type { OrchestrationV2TurnItem, ScopedThreadRef } from "@xcode/contracts";
import { T, useGT } from "gt-react";

import { cn } from "../../lib/utils";
import { useThreadVisibleTurnItems } from "../../state/entities";
import { useTurnItemDetail } from "../../state/queries";
import ChatMarkdown from "../ChatMarkdown";
import { DiffStatLabel } from "../chat/DiffStatLabel";
import { agentPreviewLines, hasAgentPreview } from "./WorkAgentStream.logic";
import { WorkMeta } from "./WorkLayout";

/** Diffs and output stay on the server until asked for, so only the latest few are. */
const PREVIEWS_SHOWN = 2;
const PREVIEW_LINES = 5;

/**
 * The end of an agent's thread as it happens: what it says in full, each step on a line, and the
 * diff or output of its latest steps. Older entries run off the top.
 */
export function WorkAgentStream({
  threadRef,
  entries,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly entries: number;
}) {
  const lines = workLiveLines(useThreadVisibleTurnItems(threadRef), entries);
  const previewed = new Set(
    lines
      .filter((line) => hasAgentPreview(line.item))
      .slice(-PREVIEWS_SHOWN)
      .map((line) => line.key),
  );
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col justify-end overflow-hidden contain-size [mask-image:linear-gradient(transparent,black_1.75rem)]">
      <div className="mb-auto flex min-w-0 flex-col gap-2 pt-4">
        {lines.length === 0 ? (
          <WorkMeta>
            <T>No output yet.</T>
          </WorkMeta>
        ) : (
          lines.map((line) =>
            line.item.type === "assistant_message" ? (
              <ChatMarkdown
                key={line.key}
                text={line.item.text}
                cwd={undefined}
                threadRef={threadRef}
                isStreaming={line.item.streaming}
                className="text-sm leading-normal"
              />
            ) : (
              <div key={line.key} className="flex min-w-0 flex-col gap-1.5">
                <Step line={line} />
                {previewed.has(line.key) ? (
                  <Preview threadRef={threadRef} item={line.item} />
                ) : null}
              </div>
            ),
          )
        )}
      </div>
    </div>
  );
}

function Step({ line }: { readonly line: WorkLiveLine }) {
  const gt = useGT();
  const running = line.tone === "running";
  const verbs: Record<WorkLiveLine["kind"], string | null> = {
    said: null,
    edited: running ? gt("Editing") : gt("Edited"),
    ran: running ? gt("Running") : gt("Ran"),
    searched: running ? gt("Searching") : gt("Searched"),
    used: null,
    asked: gt("Asked"),
    failed: gt("Failed"),
  };
  return (
    <p
      className={cn(
        "flex min-w-0 items-baseline gap-1.5 text-xs",
        line.tone === "waiting" && "text-warning-foreground",
      )}
    >
      {verbs[line.kind] === null ? null : (
        <span className="shrink-0 text-muted-foreground">{verbs[line.kind]}</span>
      )}
      <span
        className={cn(
          "min-w-0 flex-1 truncate",
          line.kind === "edited" || line.kind === "ran" ? "font-mono" : "text-muted-foreground",
        )}
      >
        {line.text}
      </span>
      {line.tone === "failed" ? (
        <span className="shrink-0 text-destructive-foreground">{gt("failed")}</span>
      ) : line.additions !== undefined || line.deletions !== undefined ? (
        <DiffStatLabel
          additions={line.additions ?? 0}
          deletions={line.deletions ?? 0}
          layout="inline"
          className="shrink-0"
        />
      ) : null}
    </p>
  );
}

function Preview({
  threadRef,
  item,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly item: OrchestrationV2TurnItem;
}) {
  const detail = useTurnItemDetail({
    ...threadRef,
    itemId: item.id,
    revision: turnItemDetailRevision(item),
  });
  const lines = agentPreviewLines(detail.data?.item ?? item, PREVIEW_LINES);
  if (lines.length === 0) return null;
  return (
    <pre className="min-w-0 overflow-hidden rounded-md border border-border/60 bg-background py-1.5 font-mono text-xs leading-normal text-muted-foreground">
      {lines.map((line, index) => (
        <span
          // oxlint-disable-next-line react/no-array-index-key -- lines of one fixed revision, which can repeat
          key={index}
          className={cn(
            "block overflow-hidden px-2.5 text-ellipsis whitespace-pre",
            line.change === "added" && "bg-diff-addition/10 text-diff-addition-foreground",
            line.change === "removed" && "bg-diff-deletion/10 text-diff-deletion-foreground",
          )}
        >
          {line.text}
        </span>
      ))}
    </pre>
  );
}
