import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@xcode/contracts";
import { resolveHarnessInstanceDisplayName } from "@xcode/client-runtime/state/harness-instance-display";
import { Atom } from "effect/reactivity";
import { CircleAlertIcon, GitBranchIcon } from "lucide-react";
import { useGT } from "gt-react";

import { useSupportsMultiplePullRequests } from "~/hooks/useSupportsMultiplePullRequests";
import { useQuietThreadShell, type useProject } from "~/state/entities";
import { EMPTY_SERVER_HARNESSES, harnessesIgnoringCheckedAtAtom } from "~/state/server";
import { textDirection } from "~/textDirection";
import { getTriggerDisplayModelName } from "./chat/harnessIconUtils";
import { HarnessInstanceIcon } from "./chat/HarnessInstanceIcon";
import { ProjectFavicon } from "./ProjectFavicon";
import { ThreadHoverCard } from "./ThreadHoverCard";
import { ThreadPullRequestsMiniList } from "./ThreadStatusIndicators";
import { MiddleTruncate } from "./ui/middle-truncate";

type ChipProject = NonNullable<ReturnType<typeof useProject>>;

const EMPTY_HARNESSES_ATOM = Atom.make(EMPTY_SERVER_HARNESSES).pipe(
  Atom.withLabel("web-thread-chip-hover-card-empty-harnesses"),
);

export function ThreadChipHoverCard(props: {
  threadRef: ScopedThreadRef;
  title: string;
  project: ChipProject | null;
  iconFallbacks: ReadonlyArray<ChipProject>;
  unreadable: boolean;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(props.threadRef);
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(
    shell?.environmentId ?? null,
  );
  const instanceId = shell
    ? (shell.runtime?.harnessInstanceId ?? shell.modelSelection.instanceId)
    : null;
  const harness = useAtomValue(
    shell && instanceId
      ? harnessesIgnoringCheckedAtAtom(shell.environmentId)
      : EMPTY_HARNESSES_ATOM,
    (harnesses) =>
      instanceId ? (harnesses.find((entry) => entry.instanceId === instanceId) ?? null) : null,
  );
  const model = shell
    ? harness?.models.find((entry) => entry.slug === shell.modelSelection.model)
    : undefined;
  const modelLabel = model
    ? getTriggerDisplayModelName(model, harness?.driver)
    : shell?.modelSelection.model.trim();
  return (
    <ThreadHoverCard
      title={props.title}
      footer={
        supportsMultiplePullRequests &&
        shell &&
        shell.pullRequests.some((link) => link.source !== "stack-dismissed") ? (
          <div className="border-t border-border/60 pt-2 pl-0.5 text-xs text-muted-foreground">
            <ThreadPullRequestsMiniList
              environmentId={shell.environmentId}
              projectId={shell.projectId}
              pullRequests={shell.pullRequests}
            />
          </div>
        ) : null
      }
    >
      {props.project ? (
        <div className="flex min-w-0 items-center gap-2">
          <ProjectFavicon
            project={props.project}
            fallbackProjects={props.iconFallbacks}
            className="size-3 shrink-0"
          />
          <div
            className="min-w-0 truncate text-foreground/75"
            dir={textDirection(props.project.title)}
          >
            {props.project.title}
          </div>
        </div>
      ) : null}
      {shell?.branch ? (
        <div className="flex min-w-0 items-center gap-2">
          <GitBranchIcon className="size-3 shrink-0 stroke-muted-foreground" />
          <MiddleTruncate value={shell.branch} className="flex" />
        </div>
      ) : null}
      {harness && modelLabel ? (
        <div className="flex min-w-0 items-center gap-2">
          <HarnessInstanceIcon
            driverKind={harness.driver}
            displayName={resolveHarnessInstanceDisplayName(harness)}
            acpRegistryIconUrl={harness.iconUrl}
            iconClassName="size-3 shrink-0 opacity-60"
          />
          <div className="min-w-0 truncate text-foreground/75">{modelLabel}</div>
        </div>
      ) : null}
      {props.unreadable ? (
        <div className="flex min-w-0 items-start gap-2 text-warning">
          <CircleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0 stroke-current" />
          <div className="min-w-0 flex-1 wrap-break-word">
            {gt`On another machine, so this machine's agent can't read it. Remove it or switch back to send.`}
          </div>
        </div>
      ) : null}
    </ThreadHoverCard>
  );
}
