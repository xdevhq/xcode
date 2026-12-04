import {
  formatHarnessSubagentStatus,
  type HarnessSubagentStatus,
} from "@xcode/client-runtime/state/thread-execution";
import { isOrchestrationV2WorkActive } from "@xcode/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ArrowUpLeftIcon } from "lucide-react";
import type { ReactNode } from "react";

import { tickTextContent } from "~/lib/tickTextContent";
import type { HarnessInstanceEntry } from "../../harnessInstances";
import { Button } from "../ui/button";
import { HarnessInstanceIcon } from "./HarnessInstanceIcon";
import {
  ReadOnlyComposerBar,
  ReadOnlyComposerLead,
  ReadOnlyComposerStatus,
} from "./ReadOnlyComposerBar";

export function HarnessSubagentBar(props: {
  readonly harness: HarnessInstanceEntry | null;
  readonly showInstanceBadge: boolean;
  readonly modelLabel: string;
  readonly effortLabel: string | null;
  /** Retained work in the child's latest turn, from rows already loaded. */
  readonly workLabel?: string | null;
  readonly status: HarnessSubagentStatus | null;
  readonly onOpenParent: (() => void) | null;
  readonly actions?: ReactNode;
}) {
  const { status } = props;
  const gt = useGT();
  const messages = useMessages();
  const live = status !== null && isOrchestrationV2WorkActive(status.status);
  const modelDescription =
    props.effortLabel === null ? props.modelLabel : `${props.modelLabel}, ${props.effortLabel}`;
  const announcement = formatHarnessSubagentStatus(
    status === null ? null : { ...status, startedAt: null },
    0,
    messages,
  );

  return (
    <ReadOnlyComposerBar
      actions={
        <>
          <span role="status" className="sr-only">
            {gt("{model} subagent: {status}", { model: modelDescription, status: announcement })}
          </span>
          <span className="shrink-0 text-muted-foreground @max-[640px]/composer-surface:sr-only">
            <T>Runs on its own</T>
          </span>
          {props.actions}
          {props.onOpenParent ? (
            <Button size="sm" variant="ghost" onClick={props.onOpenParent}>
              <ArrowUpLeftIcon />
              <span className="@max-[320px]/composer-surface:sr-only">
                <T>Open parent</T>
              </span>
            </Button>
          ) : null}
        </>
      }
    >
      <ReadOnlyComposerLead>
        {props.harness ? (
          <HarnessInstanceIcon
            driverKind={props.harness.driverKind}
            displayName={props.harness.displayName}
            accentColor={props.harness.accentColor}
            acpRegistryAgentId={props.harness.acpRegistryAgentId}
            acpRegistryIconUrl={props.harness.acpRegistryIconUrl}
            showBadge={props.showInstanceBadge}
            className="size-4 shrink-0"
            iconClassName="size-4"
            badgeClassName="right-[-0.125rem] bottom-[-0.125rem] h-3 min-w-3 px-0.5 text-5xs"
          />
        ) : null}
        <span className="min-w-0 truncate font-medium text-foreground">{props.modelLabel}</span>
        {props.effortLabel === null ? null : (
          <span className="shrink-0 text-muted-foreground">{props.effortLabel}</span>
        )}
        {props.workLabel ? (
          <span className="min-w-0 max-w-full truncate text-muted-foreground">
            {props.workLabel}
          </span>
        ) : null}
      </ReadOnlyComposerLead>
      <ReadOnlyComposerStatus
        ref={tickTextContent((nowMs) => formatHarnessSubagentStatus(status, nowMs, messages), live)}
        aria-hidden
      />
    </ReadOnlyComposerBar>
  );
}
