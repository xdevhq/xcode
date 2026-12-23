import { scopeThreadRef, scopedThreadKey } from "@xcode/client-runtime/environment";
import { presentThreadShell } from "@xcode/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@xcode/contracts";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { ArchiveIcon, ArchiveRestoreIcon, ChevronDownIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import { useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { useEnvironmentScope } from "../../state/session";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SidebarMenuButton } from "../ui/sidebar";
import { SIDEBAR_SECTION_LABELS } from "./SidebarSectionFilter";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

const PAGE_SIZE = 25;

interface SidebarArchivedShelfProps {
  readonly atBottom: boolean;
  readonly environmentIds: readonly EnvironmentId[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly activeThreadKey: string | null;
  readonly onOpen: (ref: ScopedThreadRef) => void;
  readonly onRestore: (ref: ScopedThreadRef) => Promise<void>;
}

function ArchivedRow({
  title,
  threadRef,
  active,
  onOpen,
  onRestore,
}: {
  title: string;
  threadRef: ScopedThreadRef;
  active: boolean;
  onOpen: SidebarArchivedShelfProps["onOpen"];
  onRestore: SidebarArchivedShelfProps["onRestore"];
}) {
  const gt = useGT();
  const canRestore = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const [restoring, setRestoring] = useState(false);

  return (
    <li className="flex min-w-0 items-center gap-1">
      <SidebarMenuButton
        className="min-w-0 flex-1"
        isActive={active}
        aria-current={active ? "page" : undefined}
        data-sidebar-row={scopedThreadKey(threadRef)}
        data-sidebar-parent="shelf:archived"
        onClick={() => onOpen(threadRef)}
      >
        <ArchiveIcon aria-hidden />
        <span>{title}</span>
      </SidebarMenuButton>
      {canRestore ? (
        <SidebarHeaderIconButton
          label={gt`Unarchive ${{ title }}`}
          tooltip={gt`Unarchive`}
          disabled={restoring}
          onClick={async () => {
            setRestoring(true);
            await onRestore(threadRef);
            setRestoring(false);
          }}
        >
          <ArchiveRestoreIcon aria-hidden />
        </SidebarHeaderIconButton>
      ) : null}
    </li>
  );
}

export function SidebarArchivedShelf({
  atBottom,
  environmentIds,
  scopedProjectKeys,
  activeThreadKey,
  onOpen,
  onRestore,
}: SidebarArchivedShelfProps) {
  const gt = useGT();
  const messages = useMessages();
  const [expanded, setExpanded] = useLocalStorage(
    "xcode:sidebar:archived-expanded",
    false,
    Schema.Boolean,
  );
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const { snapshots, isLoading, error, refresh } = useArchivedThreadSnapshots(environmentIds);
  const threads = snapshots
    .flatMap(({ environmentId, snapshot }) =>
      snapshot.threads
        .filter(
          (thread) =>
            scopedProjectKeys === null ||
            scopedProjectKeys.has(`${environmentId}:${thread.projectId}`),
        )
        .map((thread) => presentThreadShell(environmentId, thread)),
    )
    .toSorted((left, right) =>
      (right.archivedAt ?? right.createdAt).localeCompare(left.archivedAt ?? left.createdAt),
    );

  return (
    <li className={atBottom ? "mt-auto" : undefined} data-thread-selection-safe>
      <div className="mx-0.5">
        <CollapsibleSectionHeader
          data-sidebar-row="shelf:archived"
          expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
          accessory={<span className="font-normal tabular-nums">{threads.length}</span>}
        >
          {messages(SIDEBAR_SECTION_LABELS.archived)}
        </CollapsibleSectionHeader>
      </div>
      {expanded ? (
        <>
          <ul>
            {threads.slice(0, visibleCount).map((thread) => {
              const threadRef = scopeThreadRef(thread.environmentId, thread.id);
              const key = scopedThreadKey(threadRef);
              return (
                <ArchivedRow
                  key={key}
                  title={thread.title}
                  threadRef={threadRef}
                  active={activeThreadKey === key}
                  onOpen={onOpen}
                  onRestore={onRestore}
                />
              );
            })}
          </ul>
          {error === null ? null : (
            <SidebarMenuButton size="sm" onClick={refresh}>
              <T>Could not load archived threads. Retry</T>
            </SidebarMenuButton>
          )}
          {threads.length > visibleCount ? (
            <SidebarMenuButton
              size="sm"
              data-sidebar-row="archived:more"
              data-sidebar-parent="shelf:archived"
              onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}
            >
              <ChevronDownIcon aria-hidden />
              {gt`${plural({ count: Math.min(threads.length - visibleCount, PAGE_SIZE) }, { one: part`Show ${{ count: Math.min(threads.length - visibleCount, PAGE_SIZE) }} more`, other: part`Show ${{ count: Math.min(threads.length - visibleCount, PAGE_SIZE) }} more` })}`}
            </SidebarMenuButton>
          ) : null}
          {threads.length === 0 && error === null ? (
            <p role="status" className="px-2.5 py-1 text-xs text-sidebar-muted-foreground">
              {isLoading ? gt`Loading` : gt`No archived threads`}
            </p>
          ) : null}
        </>
      ) : null}
    </li>
  );
}
