import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@xcode/client-runtime/environment";
import {
  mcpApplicationSummary,
  mcpToggleOperation,
  type McpCatalogRow,
} from "@xcode/client-runtime/mcp-catalog-forms";
import { threadRuntimeIsActive } from "@xcode/client-runtime/state/shell";
import { COMPACT_COMMAND_PATTERN } from "@xcode/client-runtime/state/context-window";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  McpCatalogOverrideId,
  MessageId,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@xcode/contracts";
import { resolveHarnessSlashCommandsForCwd } from "@xcode/client-runtime/harnessSkills";
import { markFailedAgentsSeen } from "@xcode/client-runtime/state/thread-details";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { useComposerModelDisplay } from "../../components/ComposerModelControl";
import { buildModelOptions, serverConfigForCwd } from "../../lib/modelOptions";
import { useEnvironmentServerConfig, useThreadReportedModelSelection } from "../../state/entities";
import { mcpCatalogEnvironment } from "../../state/resources";
import { useEnvironmentScope } from "../../state/session";
import { useMcpCatalogView } from "../settings/useMcpCatalog";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { enqueueThreadOutboxMessage, threadOutboxManager } from "../../state/thread-outbox";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import type { Preferences } from "../../persistence/mobile-preferences";
import type { ThreadDetailsCollapse } from "./ThreadLiveDetailsSection";
import {
  compactUnavailableReason,
  isThreadDetailsSectionCollapsed,
  toggleThreadDetailsSection,
  type ThreadLiveDetailsSection,
} from "./threadLiveDetails.logic";

export interface LiveDetailsTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

const NO_ENTRIES: ReadonlyArray<string> = [];

function usePreferenceList(key: "threadDetailsCollapsedSections" | "seenFailedAgents") {
  return useAtomValue(mobilePreferencesAtom, (result) =>
    AsyncResult.isSuccess(result) ? (result.value[key] ?? NO_ENTRIES) : NO_ENTRIES,
  );
}

/** Folded sections persist across threads; the one the live bar opened starts open. */
export function useThreadDetailsCollapse(
  opened: ThreadLiveDetailsSection | undefined,
): ThreadDetailsCollapse {
  const collapsed = usePreferenceList("threadDetailsCollapsedSections");
  const update = useAtomCommand(saveMobilePreferences);
  const [openedSection, setOpenedSection] = useState(opened ?? null);
  return {
    isCollapsed: (id) => isThreadDetailsSectionCollapsed({ id, collapsed, opened: openedSection }),
    toggle: (id) => {
      const wasCollapsed = isThreadDetailsSectionCollapsed({
        id,
        collapsed,
        opened: openedSection,
      });
      if (id === openedSection) setOpenedSection(null);
      void update({
        transform: (current: Preferences) => ({
          threadDetailsCollapsedSections: toggleThreadDetailsSection(
            current.threadDetailsCollapsedSections ?? NO_ENTRIES,
            id,
            wasCollapsed,
          ),
        }),
      });
    },
  };
}

/** Failed agents seen on this device, by opening one or dismissing the failed badge. */
export function useSeenFailedAgents() {
  const seen = usePreferenceList("seenFailedAgents");
  const update = useAtomCommand(saveMobilePreferences);
  return {
    seen,
    markSeen: (keys: ReadonlyArray<string>) => {
      if (keys.length === 0) return;
      void update({
        transform: (current: Preferences) => ({
          seenFailedAgents: markFailedAgentsSeen(current.seenFailedAgents ?? NO_ENTRIES, keys),
        }),
      });
    },
  };
}

/** What the composer's model button shows for this thread: model, provider and effort. */
export function useThreadModelDisplay(target: LiveDetailsTarget) {
  const shell = useThreadShell(target);
  const serverConfig = useEnvironmentServerConfig(target.environmentId);
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const reportedSelection = useThreadReportedModelSelection(
    scopeThreadRef(target.environmentId, target.threadId),
  );
  const selection = shell?.modelSelection ?? null;
  const modelOption =
    shell === null || selection === null
      ? null
      : (buildModelOptions(
          serverConfigForCwd(serverConfig, selectedThreadCwd),
          selection,
          selection.instanceId,
          shell.projectId,
        ).find(
          (option) =>
            option.selection.instanceId === selection.instanceId &&
            option.selection.model === selection.model,
        ) ?? null);
  const harness = serverConfig?.harnesses.find(
    (entry) => entry.instanceId === selection?.instanceId,
  );
  const display = useComposerModelDisplay({
    modelOption,
    selection,
    harness: harness?.driver,
    reportedSelection,
    prompt: "",
  });
  if (shell === null) return null;
  return {
    ...display,
    harnessDriver: modelOption?.harnessDriver ?? harness?.driver,
    harnessIconUrl: modelOption?.harnessIconUrl,
  };
}

export function useThreadShell(target: LiveDetailsTarget) {
  return useAtomValue(
    environmentThreadShells.threadShellAtom(scopeThreadRef(target.environmentId, target.threadId)),
  );
}

/** Stop for the thread's turn and its background work: the interrupt the thread screen sends. */
export function useInterruptThread(target: LiveDetailsTarget) {
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const [stopping, setStopping] = useState(false);
  const stop = async () => {
    if (stopping || !canOperate) return;
    setStopping(true);
    const result = await interrupt({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    }).finally(() => setStopping(false));
    if (result._tag === "Failure") Dialog.alert("Could not stop", "Try again.");
  };
  return { canStop: canOperate, stopping, stop };
}

/**
 * Sends `/compact` as the composer does: a queued thread message the server runs as the
 * provider's compaction.
 */
export function useCompactThread(target: LiveDetailsTarget) {
  const shell = useThreadShell(target);
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const serverConfig = useEnvironmentServerConfig(target.environmentId);
  const threadKey = scopedThreadKey(target.environmentId, target.threadId);
  const compactQueued = useAtomValue(
    threadOutboxManager.queuedMessagesByThreadKeyAtom,
    (byThread) =>
      byThread[threadKey]?.some((message) => COMPACT_COMMAND_PATTERN.test(message.text.trim())) ??
      false,
  );
  const [sending, setSending] = useState(false);
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const instanceId = shell?.modelSelection.instanceId;
  const harness = serverConfig?.harnesses.find((entry) => entry.instanceId === instanceId);
  // Catalog digests leave a per-workspace provider's base slash commands empty; read the cwd's.
  const harnessSupportsCompact =
    harness !== undefined &&
    resolveHarnessSlashCommandsForCwd(harness, selectedThreadCwd).some(
      (command) => command.name === "compact",
    );
  const unavailableReason = compactUnavailableReason({
    canOperate,
    harnessSupportsCompact,
    busy:
      threadRuntimeIsActive(shell?.runtime ?? null) ||
      shell?.hasPendingApprovals === true ||
      shell?.hasPendingUserInput === true,
    compactQueued: compactQueued || sending,
  });
  const compact = async () => {
    if (unavailableReason !== null) return;
    setSending(true);
    const metadata = makeQueuedMessageMetadata();
    await enqueueThreadOutboxMessage({
      environmentId: target.environmentId,
      threadId: target.threadId,
      messageId: MessageId.make(metadata.messageId),
      commandId: CommandId.make(metadata.commandId),
      text: "/compact",
      attachments: [],
      createdAt: metadata.createdAt,
    })
      .catch((error: unknown) =>
        Dialog.alert(
          "Could not compact",
          error instanceof Error ? error.message : "Failed to queue /compact.",
        ),
      )
      .finally(() => setSending(false));
  };
  return { unavailableReason, compact };
}

/**
 * The thread's MCP servers and a switch for each. Switches write the thread's session overlay,
 * the same write Settings makes for "this thread", so they need the thread to have run.
 */
export function useThreadMcpServers(target: LiveDetailsTarget, projectId: ProjectId | null) {
  const { environmentId } = target;
  const { rows, baseline, snapshot, failed, refresh } = useMcpCatalogView({
    environmentId,
    projectId,
    threadId: target.threadId,
  });
  const canWrite = useAtomValue(mcpCatalogEnvironment.write.permissionAtom(environmentId));
  const write = useAtomCommand(mcpCatalogEnvironment.write, { reportFailure: false });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const session = baseline?.scope === "session" ? baseline : null;
  const writable = canWrite && session !== null;

  const toggle = async (row: McpCatalogRow) => {
    if (!writable || busyKey !== null || session === null) return;
    const operation = mcpToggleOperation({
      scope: "session",
      scopeId: session.scopeId,
      row,
      newOverrideId: McpCatalogOverrideId.make(uuidv4()),
    });
    if (!operation.ok) {
      Dialog.alert("Could not change server", operation.error);
      return;
    }
    setBusyKey(row.definition.definitionId);
    const result = await write({
      environmentId,
      input: {
        scope: "session",
        scopeId: session.scopeId,
        expectedRevision: session.revision,
        operation: operation.value,
      },
    }).finally(() => setBusyKey(null));
    refresh();
    if (result._tag === "Failure") Dialog.alert("Could not change server", "Try again.");
  };

  return {
    rows,
    writable,
    hasSession: session !== null,
    delivery: snapshot === null ? null : mcpApplicationSummary(snapshot),
    busy: busyKey !== null,
    failed: failed?.error ?? null,
    toggle,
  };
}
