import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItemStatus,
  OrchestrationProjectShell,
  ServerHarness,
  HarnessDriverKind,
  HarnessInstanceId,
  OrchestrationV2Subagent,
} from "@xcode/contracts";
import {
  resolveSubagentMetadata,
  subagentCardPreview,
} from "@xcode/client-runtime/state/subagent-display";
import { formatSelectedEffort } from "@xcode/client-runtime/state/thread-execution";
import { resolveSelectableModel } from "@xcode/shared/model";
import { getTraitsSpeedDisplay, TraitsSpeedIcon } from "./TraitsSpeed";
import { useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";
import {
  BotIcon,
  CheckIcon,
  CircleDashedIcon,
  CircleXIcon,
  FolderIcon,
  GitBranchIcon,
  TerminalIcon,
} from "lucide-react";
import { ThreadHoverCard } from "../ThreadHoverCard";
import { MiddleTruncate } from "../ui/middle-truncate";
import { HarnessInstanceIcon } from "./HarnessInstanceIcon";
import { cn } from "~/lib/utils";
import { deriveHarnessInstanceEntries, shouldShowInstanceBadge } from "../../harnessInstances";

export function SubagentTooltipContent(props: {
  title: string;
  model: string | null;
  harnessInstanceId: HarnessInstanceId;
  origin: OrchestrationV2Subagent["origin"];
  modelSelection?: OrchestrationV2Subagent["modelSelection"];
  harness?: ServerHarness | undefined;
  harnesses?: ReadonlyArray<ServerHarness> | undefined;
  driver?: HarnessDriverKind | undefined;
  elapsed?: ReactNode;
  parentThread?: Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath"> | undefined;
  childThread?:
    | Pick<OrchestrationV2ThreadShell, "branch" | "worktreePath" | "modelSelection">
    | undefined;
  parentProject?: Pick<OrchestrationProjectShell, "workspaceRoot"> | undefined;
  childProject?: Pick<OrchestrationProjectShell, "id" | "title" | "workspaceRoot"> | undefined;
  status: OrchestrationV2TurnItemStatus;
  result?: string | null | undefined;
  progress?: string | null | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const childSelection =
    props.modelSelection ??
    (props.origin === "app_owned" ? props.childThread?.modelSelection : undefined);
  const {
    modelLabel,
    modelSlug,
    workspace: metadata,
  } = resolveSubagentMetadata(
    {
      ...props,
      modelSelection: props.model?.trim() ? props.modelSelection : childSelection,
    },
    messages,
  );
  const hasProjectRow =
    props.parentThread !== undefined &&
    props.childProject !== undefined &&
    props.childProject.id !== props.parentThread.projectId;
  const preview = subagentCardPreview(props);
  const harnessModel = props.harness?.models.find((candidate) => candidate.slug === modelSlug);
  const childModel = props.harness
    ? (resolveSelectableModel(props.harness.driver, childSelection?.model, props.harness.models) ??
      childSelection?.model.trim())
    : childSelection?.model.trim();
  const harness = props.harness;
  const matchingSelection =
    childModel === modelSlug && childSelection?.instanceId === props.harnessInstanceId
      ? childSelection
      : undefined;
  const effort = formatSelectedEffort(
    matchingSelection,
    harnessModel?.capabilities?.optionDescriptors,
  );
  const speed = harness
    ? harnessModel?.capabilities?.optionDescriptors
        ?.map((descriptor) => {
          const saved = matchingSelection?.options?.find((option) => option.id === descriptor.id);
          if (
            descriptor.id === "fastMode" &&
            descriptor.type === "boolean" &&
            typeof saved?.value === "boolean"
          ) {
            return getTraitsSpeedDisplay(
              {
                ...descriptor,
                currentValue: saved.value,
              },
              messages,
            );
          }
          if (
            descriptor.id === "serviceTier" &&
            descriptor.type === "select" &&
            typeof saved?.value === "string" &&
            descriptor.options.some((option) => option.id === saved.value)
          ) {
            return getTraitsSpeedDisplay(
              {
                ...descriptor,
                currentValue: saved.value,
              },
              messages,
            );
          }
          return null;
        })
        .find(Boolean)
    : undefined;
  const driver = props.harness?.driver ?? props.driver;
  const entries = deriveHarnessInstanceEntries(props.harnesses ?? []);
  const entry = entries.find((candidate) => candidate.instanceId === props.harness?.instanceId);
  const showInstanceBadge = entry !== undefined && shouldShowInstanceBadge(entry, entries);
  const working = ["running", "in_progress", "pending", "waiting"].includes(props.status);
  const failed = ["failed", "error"].includes(props.status);
  const StatusIcon = working
    ? CircleDashedIcon
    : failed
      ? CircleXIcon
      : props.status === "completed"
        ? CheckIcon
        : CircleDashedIcon;
  return (
    <ThreadHoverCard title={props.title}>
      <div className="flex min-w-0 items-center gap-2">
        {driver ? (
          <HarnessInstanceIcon
            driverKind={driver}
            displayName={entry?.displayName ?? props.harness?.displayName ?? driver}
            accentColor={entry?.accentColor}
            acpRegistryIconUrl={props.harness?.iconUrl}
            showBadge={showInstanceBadge && entry?.accentColor !== undefined}
            badgeContent="none"
            badgeClassName="h-2 min-w-2 px-0"
            iconClassName="size-3 shrink-0 opacity-60"
          />
        ) : (
          <BotIcon className="size-3 shrink-0" />
        )}
        <span className="inline-flex min-w-0 items-center gap-1 text-foreground/75">
          <span className="min-w-0 truncate">
            {showInstanceBadge ? `${modelLabel} · ${entry.displayName}` : modelLabel}
          </span>
          {effort || speed?.speedIcon ? (
            <span className="inline-flex shrink-0 items-center gap-1">
              {effort ? " · " : null}
              {speed?.speedIcon && harness ? (
                <TraitsSpeedIcon harness={harness.driver} speedIcon={speed.speedIcon} size="xs" />
              ) : null}
              {effort}
            </span>
          ) : null}
        </span>
      </div>
      <div className="flex min-w-0 items-center justify-between gap-4">
        <span
          className={cn(
            "inline-flex items-center gap-1 rounded-sm font-medium capitalize",
            working
              ? "text-info"
              : failed
                ? "text-error"
                : props.status === "completed"
                  ? "text-success"
                  : "text-muted-foreground",
          )}
        >
          <StatusIcon aria-hidden className="size-3 shrink-0" />
          {props.status === "idle"
            ? gt({ context: "subagent status" })`idle`
            : props.status === "pending"
              ? gt({ context: "subagent status" })`pending`
              : props.status === "running"
                ? gt({ context: "subagent status" })`running`
                : props.status === "waiting"
                  ? gt({ context: "subagent status" })`waiting`
                  : props.status === "completed"
                    ? gt({ context: "subagent status" })`completed`
                    : props.status === "failed"
                      ? gt({ context: "subagent status" })`failed`
                      : props.status === "cancelled"
                        ? gt({ context: "subagent status" })`cancelled`
                        : props.status === "interrupted"
                          ? gt({ context: "subagent status" })`interrupted`
                          : (props.status as string).replaceAll("_", " ")}
        </span>
        {props.elapsed}
      </div>
      {metadata.map(({ label, value }, index) => {
        const Icon =
          props.childThread?.branch && !(hasProjectRow && index === 0) ? GitBranchIcon : FolderIcon;
        return (
          <div key={label} className="flex min-w-0 items-center gap-2">
            <Icon aria-hidden className="size-3 shrink-0" />
            <span className="sr-only">{label}</span>
            <MiddleTruncate value={value} className="flex" showTitle={false} />
          </div>
        );
      })}
      {preview ? (
        <div className="flex min-w-0 items-center gap-2">
          <TerminalIcon aria-hidden className="size-3 shrink-0" />
          <MiddleTruncate value={preview} className="flex" showTitle={false} />
        </div>
      ) : null}
    </ThreadHoverCard>
  );
}
