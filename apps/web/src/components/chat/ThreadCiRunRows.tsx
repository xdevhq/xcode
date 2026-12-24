import type { ScopedThreadRef, ThreadCiRunWatch } from "@xcode/contracts";
import { T, useGT } from "gt-react";
import { EyeOffIcon, LoaderIcon } from "lucide-react";

import { useQuietThreadShell } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const NO_RUNS: ReadonlyArray<ThreadCiRunWatch> = [];

export function useThreadCiRuns(threadRef: ScopedThreadRef) {
  return useQuietThreadShell(threadRef)?.ciRuns ?? NO_RUNS;
}

/** The CI runs this thread waits for, each with a way to stop waiting. */
export function ThreadCiRunRows({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const runs = useThreadCiRuns(threadRef);
  const unwatch = useAtomCommand(threadEnvironment.unwatchCiRun, { reportFailure: true });
  if (runs.length === 0) return null;
  return (
    <section aria-label={gt`Watched CI runs`} className="flex flex-col">
      {runs.map((run) => {
        const name = run.name ?? run.workflow ?? run.repository;
        const label = (
          <>
            <LoaderIcon aria-hidden className="size-4 shrink-0" />
            <span className="min-w-0 truncate">{name}</span>
            <span className="shrink-0 text-xs text-muted-foreground/75">
              {run.runId === undefined ? <T>Waiting to start</T> : <T>Running</T>}
            </span>
          </>
        );
        const rowClass = "flex min-w-0 flex-1 items-center gap-3 text-sm text-muted-foreground";
        return (
          <div
            key={run.id}
            className="flex min-h-8 min-w-0 items-center gap-2 rounded-lg px-2.5 hover:bg-accent/60"
          >
            {run.url === undefined ? (
              <span className={rowClass}>{label}</span>
            ) : (
              <a href={run.url} target="_blank" rel="noopener noreferrer" className={rowClass}>
                {label}
              </a>
            )}
            <SharedTooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-micro"
                  aria-label={gt`Stop watching ${{ name }}`}
                  onClick={() =>
                    void unwatch({
                      environmentId: threadRef.environmentId,
                      input: { threadId: threadRef.threadId, watchId: run.id },
                    })
                  }
                />
              }
              label={gt`Stop watching`}
            >
              <EyeOffIcon className="size-3.5" />
            </SharedTooltipTrigger>
          </div>
        );
      })}
    </section>
  );
}
