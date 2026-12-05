import type { ProjectAgentChangesThread, RunId } from "@xcode/contracts";
import { T, Var, useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";

import { baseNameOf, parentPathOf } from "../files/fileEntryActions";
import type { FilesPageGitFile } from "./filesPageChanges";

const STATUS_LETTER: Record<FilesPageGitFile["status"], string> = {
  added: "A",
  deleted: "D",
  ignored: "I",
  modified: "M",
  renamed: "R",
  untracked: "U",
};

const STATUS_CLASS: Record<FilesPageGitFile["status"], string> = {
  added: "text-success",
  deleted: "text-destructive",
  ignored: "text-muted-foreground",
  modified: "text-warning",
  renamed: "text-info",
  untracked: "text-success",
};

function LineCounts(props: { readonly additions: number; readonly deletions: number }) {
  return (
    <span className="shrink-0 font-mono text-2xs tabular-nums">
      {props.additions > 0 ? <span className="text-success">+{props.additions}</span> : null}
      {props.additions > 0 && props.deletions > 0 ? " " : null}
      {props.deletions > 0 ? <span className="text-destructive">−{props.deletions}</span> : null}
    </span>
  );
}

function ChangedRow(props: {
  readonly path: string;
  readonly status: FilesPageGitFile["status"] | null;
  readonly additions: number;
  readonly deletions: number;
  readonly active: boolean;
  readonly onOpen: () => void;
  readonly onOpenDiff?: (() => void) | undefined;
}) {
  const gt = useGT();
  const deleted = props.status === "deleted";
  return (
    <div
      className={cn(
        "group/row flex h-6 items-center gap-1.5 pr-1.5 pl-6 text-xs",
        props.active ? "bg-accent text-accent-foreground" : "hover:bg-accent/40",
      )}
    >
      <button
        type="button"
        disabled={deleted}
        className={cn(
          "flex min-w-0 flex-1 items-baseline gap-1.5 text-left font-mono disabled:cursor-default",
          deleted && "line-through opacity-70",
        )}
        onClick={props.onOpen}
      >
        <span className="truncate">{baseNameOf(props.path)}</span>
        <span className="truncate text-2xs text-muted-foreground">{parentPathOf(props.path)}</span>
      </button>
      <LineCounts additions={props.additions} deletions={props.deletions} />
      {props.onOpenDiff ? (
        <span className="opacity-0 group-hover/row:opacity-100 focus-within:opacity-100">
          <Button type="button" size="micro" variant="outline" onClick={props.onOpenDiff}>
            {gt("Diff", { $context: "button: open this file's changes" })}
          </Button>
        </span>
      ) : null}
      {props.status === null ? null : (
        <span
          className={cn(
            "w-3 shrink-0 text-center text-2xs font-semibold",
            STATUS_CLASS[props.status],
          )}
        >
          {STATUS_LETTER[props.status]}
        </span>
      )}
    </div>
  );
}

export interface FilesChangedSectionProps {
  readonly agentThreads: ReadonlyArray<ProjectAgentChangesThread>;
  readonly gitFiles: ReadonlyArray<FilesPageGitFile>;
  readonly activePath: string | null;
  readonly error: string | null;
  readonly onOpenFile: (path: string) => void;
  readonly onOpenDiff: (thread: ProjectAgentChangesThread, runId: RunId, path: string) => void;
}

/** What moved in this workspace, grouped by the agent that changed it, then everything else. */
export function FilesChangedSection(props: FilesChangedSectionProps) {
  const gt = useGT();
  const [open, setOpen] = useState(true);
  const gitByPath = new Map(props.gitFiles.map((file) => [file.path, file]));
  const agentPaths = new Set(
    props.agentThreads.flatMap((thread) => thread.files.map((file) => file.path)),
  );
  const yourFiles = props.gitFiles.filter((file) => !agentPaths.has(file.path));
  const total = new Set([...agentPaths, ...props.gitFiles.map((file) => file.path)]).size;
  return (
    <section
      aria-label={gt("Changed files")}
      className="flex max-h-[45%] min-h-0 shrink-0 flex-col border-t border-border/60"
    >
      <button
        type="button"
        aria-expanded={open}
        className="flex h-7 shrink-0 items-center gap-1 px-2 text-2xs font-medium tracking-wide text-muted-foreground uppercase hover:text-foreground"
        onClick={() => setOpen(!open)}
      >
        {open ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />}
        <T>
          Changed · <Var>{total}</Var>
        </T>
      </button>
      {open ? (
        <div className="min-h-0 overflow-y-auto pb-1">
          {props.error ? (
            <p className="px-3 py-1 text-2xs text-destructive">{props.error}</p>
          ) : null}
          {total === 0 && !props.error ? (
            <p className="px-3 py-1 text-xs text-muted-foreground">
              <T>No changes in this workspace.</T>
            </p>
          ) : null}
          {props.agentThreads.map((thread) => (
            <div key={thread.threadId}>
              <div className="flex h-6 items-center gap-1.5 px-3 text-2xs text-muted-foreground">
                {thread.running ? (
                  <Spinner className="size-3" />
                ) : (
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-primary" />
                )}
                <span className="truncate">{thread.title}</span>
                <span className="ml-auto shrink-0 tabular-nums">
                  {gt("{count} files", { count: thread.files.length })}
                  {thread.filesTruncated ? "+" : ""}
                </span>
              </div>
              {thread.files.map((file) => {
                const git = gitByPath.get(file.path);
                const latestRun = file.runs[0];
                return (
                  <ChangedRow
                    key={file.path}
                    path={file.path}
                    status={git?.status ?? null}
                    additions={file.additions}
                    deletions={file.deletions}
                    active={props.activePath === file.path}
                    onOpen={() => props.onOpenFile(file.path)}
                    onOpenDiff={
                      latestRun === undefined
                        ? undefined
                        : () => props.onOpenDiff(thread, latestRun.runId, file.path)
                    }
                  />
                );
              })}
            </div>
          ))}
          {yourFiles.length > 0 ? (
            <div>
              <div className="flex h-6 items-center px-3 text-2xs text-muted-foreground">
                <T>Not from an agent</T>
              </div>
              {yourFiles.map((file) => (
                <ChangedRow
                  key={file.path}
                  path={file.path}
                  status={file.status}
                  additions={file.insertions}
                  deletions={file.deletions}
                  active={props.activePath === file.path}
                  onOpen={() => props.onOpenFile(file.path)}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
