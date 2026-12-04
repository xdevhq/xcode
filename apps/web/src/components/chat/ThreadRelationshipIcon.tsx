import type { HarnessDriverKind, ServerHarness } from "@xcode/contracts";
import { msg } from "gt-react";
import { BotIcon, type LucideIcon } from "lucide-react";
import { m, type MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import {
  hasInstanceBadge,
  shouldShowInstanceBadge,
  type HarnessInstanceEntry,
} from "../../harnessInstances";
import { HarnessInstanceIcon } from "./HarnessInstanceIcon";

export function threadRelationshipStatusLabel(
  status: string | null,
  resolve: MessageResolver = m,
): string {
  switch (status) {
    case "preparing":
    case "starting":
      return resolve(msg("Starting", { $context: "agent status" }));
    case "running":
    case "in_progress":
      return resolve(msg("Running", { $context: "agent status" }));
    case "pending":
    case "queued":
      return resolve(msg("Queued", { $context: "agent status" }));
    case "waiting":
    case "blocked":
      return resolve(msg("Waiting", { $context: "agent status" }));
    case "completed":
      return resolve(msg("Done", { $context: "agent status" }));
    case "failed":
    case "error":
      return resolve(msg("Failed", { $context: "agent status" }));
    case "cancelled":
    case "interrupted":
      return resolve(msg("Stopped", { $context: "agent status" }));
    case "rolled_back":
      return resolve(msg("Reverted", { $context: "agent status" }));
    case "resolved_native":
      return resolve(msg("Resolved (native)", { $context: "agent status" }));
    case "resolved_portable":
      return resolve(msg("Resolved (portable)", { $context: "agent status" }));
    case "consumed":
      return resolve(msg("Consumed", { $context: "agent status" }));
    case "superseded":
      return resolve(msg("Superseded", { $context: "agent status" }));
    case "idle":
      return resolve(msg("Idle", { $context: "agent status" }));
    default:
      return resolve(msg("Unknown", { $context: "agent status" }));
  }
}

export function ThreadRelationshipIcon({
  driver,
  harness,
  harnessEntries = [],
  anyInstanceBadge = hasInstanceBadge(harnessEntries),
  status,
  fallbackIcon: FallbackIcon = BotIcon,
}: {
  driver?: HarnessDriverKind | undefined;
  harness?: ServerHarness | undefined;
  harnessEntries?: ReadonlyArray<HarnessInstanceEntry>;
  /** For rows that can't take `harnessEntries` but sit in the same list as rows that do. */
  anyInstanceBadge?: boolean;
  status: string | null;
  fallbackIcon?: LucideIcon;
}) {
  const iconClassName = "size-4 shrink-0 text-muted-foreground";
  const entry = driver
    ? harnessEntries.find((candidate) => candidate.instanceId === harness?.instanceId)
    : undefined;
  const showInstanceBadge = entry !== undefined && shouldShowInstanceBadge(entry, harnessEntries);
  return (
    <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
      {driver ? (
        <HarnessInstanceIcon
          driverKind={driver}
          displayName={entry?.displayName ?? harness?.displayName ?? driver}
          accentColor={entry?.accentColor}
          acpRegistryAgentId={entry?.acpRegistryAgentId}
          acpRegistryIconUrl={entry?.acpRegistryIconUrl ?? harness?.iconUrl}
          showBadge={showInstanceBadge}
          size="compact"
          iconClassName={iconClassName}
          className="z-auto"
        />
      ) : (
        <FallbackIcon className={iconClassName} />
      )}
      <span
        className={cn(
          "absolute -right-1 size-2 rounded-full border-2 border-card",
          anyInstanceBadge ? "-top-1" : "-bottom-1",
          status === "running" ||
            status === "in_progress" ||
            status === "pending" ||
            status === "waiting"
            ? "bg-info"
            : status === "failed" || status === "error"
              ? "bg-destructive"
              : status === "completed"
                ? "bg-success"
                : "bg-muted-foreground/45",
        )}
        aria-hidden="true"
      />
    </span>
  );
}
