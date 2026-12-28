import type { ThreadStructure } from "@xcode/client-runtime/state/models";
import type {
  EnvironmentId,
  OrchestrationV2PendingBackgroundTask,
  ProjectId,
  HarnessInstanceId,
  ScopedThreadRef,
  ServerHarness,
  ThreadId,
  UsageLimitSourceSnapshots,
} from "@xcode/contracts";
import { formatDiffCount } from "@xcode/client-runtime/diff-count";
import { scopeProjectRef } from "@xcode/client-runtime/environment";
import { isScratchProject } from "@xcode/client-runtime/state/projects";
import type { ComposerThreadTarget, DraftId } from "../../composerDraftStore";
import { type EnvMode } from "../BranchToolbar.logic";
import { BranchToolbar } from "../BranchToolbar";
import BaseGitActionsControl, { useChangesTotals } from "../GitActionsControl";
import { GitBranchIcon, SlidersHorizontalIcon } from "lucide-react";
import { T } from "gt-react";
import {
  lazy,
  memo,
  Suspense,
  useState,
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useClientSettings } from "../../hooks/useSettings";
import { useProject } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { vcsEnvironment } from "../../state/vcs";
import { ThreadCiRunRows } from "./ThreadCiRunRows";
import { ThreadDetailsThreadPrRows } from "./ThreadDetailsPrRows";
import { cn } from "../../lib/utils";
import { Menu, MenuPopup } from "../ui/menu";
import {
  ThreadDetailsAgentActivitySection,
  ThreadDetailsAgentRoutinesSection,
  ThreadDetailsAgentStatusSection,
  type ThreadDetailsAgent,
} from "./ThreadDetailsAgentSections";
import { ThreadDetailsBlocks } from "./ThreadDetailsBlocks";
import { ThreadDetailsMachineLoad } from "./ThreadDetailsMachineLoad";
import { ThreadDetailsTasks } from "./ThreadDetailsTasks";
import type { TaskListPlan } from "../../session-logic";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsItemsMenuItems } from "./ThreadDetailsItemsMenu";
import { ThreadDetailsAutoCollapse, ThreadDetailsSummary } from "./ThreadDetailsSection";
import {
  ThreadDetailsProcessesSection,
  ThreadDetailsContextSection,
  ThreadDetailsTasksSection,
  type ThreadDetailsContextProps,
} from "./ThreadDetailsSections";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";
import { ThreadRepositorySections } from "./ThreadRepositorySections";
import {
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  THREAD_DETAILS_ITEMS,
  type ThreadDetailsBlockId,
} from "./threadDetailsItems";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { serverEnvironment } from "../../state/server";
import { ThreadDetailsThreadIssueRows } from "./ThreadDetailsIssueRows";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

const GitActionsControl = memo(BaseGitActionsControl);
// Both reuse settings and usage-page modules; keep them out of the chat bundle.
const ThreadDetailsUsageSection = lazy(() => import("./ThreadDetailsUsageSection"));
const ThreadDetailsMcpSection = lazy(() => import("./ThreadDetailsMcpSection"));

export interface ThreadDetailsPanelProps extends Pick<
  ComponentProps<typeof ThreadDetailsCard>,
  "anchor" | "handle"
> {
  forceNewWorktree?: boolean;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  projectId: ProjectId;
  worktreePath: string | null;
  isServerThread: boolean;
  draftId?: DraftId;
  composerDraftTarget: ComposerThreadTarget;
  activeProjectName: string | undefined;
  gitCwd: string | null;
  workspaceMutationId: string | null;
  isGitRepo: boolean;
  envLocked: boolean;
  machineLocked?: boolean;
  onEnvModeChange: (mode: EnvMode) => void;
  envMode: EnvMode;
  activeThreadBranchOverride?: string | null;
  onActiveThreadBranchOverrideChange?: (branch: string | null) => void;
  startFromOrigin: boolean;
  onStartFromOriginChange: (startFromOrigin: boolean) => void;
  onCheckoutPullRequestRequest?: (reference: string) => void;
  onComposerFocusRequest: () => void;
  onOpenChanges?: () => void;
  onOpenSourceControl?: (() => void) | undefined;
  context: ThreadDetailsContextProps;
  harnesses: readonly ServerHarness[];
  usageLimitSources: UsageLimitSourceSnapshots;
  harnessInstanceId: HarnessInstanceId | null;
  /** The composer's pick, which a pending handoff moves off the running provider. */
  usageHarnessInstanceId: HarnessInstanceId | null;
  /** The model the usage pick runs, which narrows a hub's pooled limits to the accounts it routes. */
  usageModel: string | null;
  branch: string | null;
  plans: ThreadStructure["plans"];
  runs: ThreadStructure["runs"];
  pendingBackgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  /** An agent's home chat gets a status and schedule view instead of the project's. */
  agent?: ThreadDetailsAgent | null;
  taskList: TaskListPlan | null;
}

/** Branch plus the same line totals the expanded Changes row shows. */
function VersionControlSummary(props: {
  readonly threadRef: ScopedThreadRef;
  readonly gitCwd: string | null;
  readonly workspaceMutationId: string | null;
  readonly branch: string | null;
}) {
  const { data: status } = useEnvironmentQuery(
    props.gitCwd === null
      ? null
      : vcsEnvironment.status({
          environmentId: props.threadRef.environmentId,
          input: { cwd: props.gitCwd },
        }),
  );
  const totals = useChangesTotals({
    activeThreadRef: props.threadRef,
    gitCwd: props.gitCwd,
    status,
    workspaceMutationId: props.workspaceMutationId,
    enabled: status?.isRepo ?? false,
  });
  const hasChanges = totals !== null && (totals.insertions > 0 || totals.deletions > 0);
  if (!props.branch && !hasChanges) return null;
  return (
    <ThreadDetailsSummary>
      {hasChanges ? (
        <span className="flex shrink-0 items-baseline gap-1.5 font-mono">
          <span className="text-diff-addition-foreground">
            +{formatDiffCount(totals.insertions)}
          </span>
          <span className="text-diff-deletion-foreground">
            -{formatDiffCount(totals.deletions)}
          </span>
        </span>
      ) : null}
      {props.branch ? (
        <>
          <GitBranchIcon className="size-3 shrink-0" aria-hidden />
          <span className="truncate font-mono">{props.branch}</span>
        </>
      ) : null}
    </ThreadDetailsSummary>
  );
}

const scratchWorkspaceRootAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): string | null | undefined => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return config == null ? undefined : (config.scratchWorkspaceRoot ?? null);
  }).pipe(Atom.withLabel(`web-scratch-workspace-root:${environmentId}`)),
);

export function ThreadDetailsPanel(props: ThreadDetailsPanelProps) {
  const serverThread = props.isServerThread && !props.draftId;
  const visible = useClientSettings(resolveThreadDetailsVisibility);
  const order = useClientSettings(resolveThreadDetailsOrder);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const activeThreadRef = { environmentId: props.environmentId, threadId: props.threadId };
  const project = useProject(scopeProjectRef(props.environmentId, props.projectId));
  const scratchWorkspaceRoot = useAtomValue(scratchWorkspaceRootAtomFamily(props.environmentId));
  const tracksFolders = (project?.trackedFolders?.length ?? 0) > 0;
  // A worktree thread reaches tracked repositories only through its own task folder.
  const taskFolderQuery = useEnvironmentQuery(
    // Asked whatever the project tracks now: a thread keeps its task folder when that changes.
    props.isServerThread && props.worktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId: props.environmentId,
          input: { worktreePath: props.worktreePath },
        })
      : null,
  );
  const taskFolder = taskFolderQuery.data?.taskFolder ?? null;
  // A task folder's plain project directory can sit inside someone else's repository.
  const folderIsRepo = props.isGitRepo && taskFolder?.projectIsWorktree !== false;
  // A No project thread's folder sits inside the shared scratch root, so it must never get git.
  // Until the config and project load, a No project thread looks like any other folder.
  const offersGit =
    props.gitCwd !== null &&
    scratchWorkspaceRoot !== undefined &&
    project !== null &&
    !isScratchProject(project, scratchWorkspaceRoot);
  // Until its new worktree exists, `gitCwd` is the project's checkout, whose changes it won't get.
  const awaitsNewWorktree =
    props.forceNewWorktree || (props.envMode === "worktree" && props.worktreePath === null);
  const showChanges = visible.changes && !awaitsNewWorktree;
  // Version Control rows, so the section renders only when one of them does.
  const showVersionControl = {
    branch: offersGit && folderIsRepo && visible.branch,
    // Without a branch selector, linked pull requests and issues still need somewhere to show.
    pullRequests: !(offersGit && folderIsRepo) && visible.branch,
    // A plain folder that tracks repositories is not asked to become one itself.
    git:
      offersGit &&
      props.gitCwd !== null &&
      Boolean(props.activeProjectName) &&
      (folderIsRepo
        ? visible.gitActions || showChanges
        : visible.gitActions && !tracksFolders && taskFolder === null),
    // Also for a project that tracks nothing: a thread can change a submodule.
    repositories: offersGit && visible.repositories,
  };
  const branchToolbarProps = {
    showGitControls: folderIsRepo,
    environmentId: props.environmentId,
    threadId: props.threadId,
    projectId: props.projectId,
    worktreePath: props.worktreePath,
    isServerThread: props.isServerThread,
    ...(props.draftId ? { draftId: props.draftId } : {}),
    onEnvModeChange: props.onEnvModeChange,
    startFromOrigin: props.startFromOrigin,
    onStartFromOriginChange: props.onStartFromOriginChange,
    envMode: props.envMode,
    ...(props.activeThreadBranchOverride !== undefined
      ? { activeThreadBranchOverride: props.activeThreadBranchOverride }
      : {}),
    ...(props.onActiveThreadBranchOverrideChange
      ? { onActiveThreadBranchOverrideChange: props.onActiveThreadBranchOverrideChange }
      : {}),
    envLocked: props.envLocked,
    machineLocked: props.machineLocked ?? props.envLocked,
    forceNewWorktree: props.forceNewWorktree ?? false,
    onComposerFocusRequest: props.onComposerFocusRequest,
    composerTarget: props.composerDraftTarget,
    ...(props.onCheckoutPullRequestRequest
      ? { onCheckoutPullRequestRequest: props.onCheckoutPullRequestRequest }
      : {}),
  };

  return (
    <ThreadDetailsCard
      threadRef={{ environmentId: props.environmentId, threadId: props.threadId }}
      anchor={props.anchor}
      handle={props.handle}
      contentKey={`${order.join()}:${THREAD_DETAILS_ITEMS.filter((item) => visible[item.id])
        .map((item) => item.id)
        .join(",")}:${showChanges}`}
      // An agent home shows its own sections, which the item choices do not cover.
      {...(props.agent
        ? {}
        : {
            onContextMenu: (event: MouseEvent<HTMLDivElement>) => {
              // Popups the card opens bubble here through React; they, fields, links, and selected text
              // keep their own menus.
              const target = event.target;
              const selection = event.currentTarget.ownerDocument.getSelection();
              if (
                !(target instanceof Element) ||
                !event.currentTarget.contains(target) ||
                target.closest("input, textarea, [contenteditable], a[href]") ||
                (selection &&
                  !selection.isCollapsed &&
                  (event.currentTarget.contains(selection.anchorNode) ||
                    event.currentTarget.contains(selection.focusNode)))
              )
                return;
              event.preventDefault();
              setMenuPosition({ x: event.clientX, y: event.clientY });
            },
          })}
    >
      {(density) => {
        if (props.agent)
          return (
            <>
              <ThreadDetailsAgentStatusSection agent={props.agent} />
              {serverThread ? (
                <ThreadDetailsAutoCollapse collapsed={density === "essential"}>
                  <ThreadDetailsTasksSection
                    environmentId={props.environmentId}
                    threadId={props.threadId}
                    plans={props.plans}
                    runs={props.runs}
                  />
                </ThreadDetailsAutoCollapse>
              ) : null}
              {serverThread ? (
                <ThreadDetailsAutoCollapse collapsed={density === "essential"}>
                  <ThreadDetailsProcessesSection
                    environmentId={props.environmentId}
                    threadId={props.threadId}
                    projectId={props.projectId}
                    pendingBackgroundTasks={props.pendingBackgroundTasks}
                    showTerminals={visible.terminals}
                    showServers={!props.draftId && visible.servers}
                  />
                </ThreadDetailsAutoCollapse>
              ) : null}
              <ThreadDetailsAutoCollapse collapsed={density === "essential"}>
                <ThreadDetailsAgentActivitySection agent={props.agent} />
              </ThreadDetailsAutoCollapse>
              <ThreadDetailsAutoCollapse collapsed={density === "essential"}>
                <ThreadDetailsAgentRoutinesSection agent={props.agent} />
              </ThreadDetailsAutoCollapse>
              <ThreadDetailsAutoCollapse collapsed={density !== "full"}>
                <ThreadDetailsContextSection {...props.context} separated />
              </ThreadDetailsAutoCollapse>
              <ThreadDetailsAutoCollapse collapsed={density !== "full"}>
                <Suspense fallback={null}>
                  <ThreadDetailsUsageSection
                    environmentId={props.environmentId}
                    harnesses={props.harnesses}
                    usageLimitSources={props.usageLimitSources}
                    harnessInstanceId={props.usageHarnessInstanceId}
                    model={props.usageModel}
                  />
                </Suspense>
              </ThreadDetailsAutoCollapse>
            </>
          );
        const blocks: Record<ThreadDetailsBlockId, ReactNode> = {
          environment: null,
          workspace: null,
          openIn: null,
          scripts: null,
          branch:
            showVersionControl.branch || showVersionControl.pullRequests ? (
              <>
                {showVersionControl.branch ? (
                  <BranchToolbar
                    layout="panel"
                    panelSection="branch"
                    {...branchToolbarProps}
                    onOpenSourceControl={props.onOpenSourceControl}
                  />
                ) : null}
                {showVersionControl.pullRequests ? (
                  <>
                    <ThreadDetailsThreadPrRows
                      threadRef={activeThreadRef}
                      project={project}
                      composerTarget={props.composerDraftTarget}
                    />
                    <ThreadCiRunRows threadRef={activeThreadRef} />
                    <ThreadDetailsThreadIssueRows threadRef={activeThreadRef} />
                  </>
                ) : null}
              </>
            ) : null,
          git:
            showVersionControl.git && props.gitCwd ? (
              <GitActionsControl
                displayMode="panel"
                showActions={visible.gitActions}
                showChanges={showChanges}
                compact={density !== "full"}
                gitCwd={props.gitCwd}
                name={props.activeProjectName ?? ""}
                workspaceMutationId={props.workspaceMutationId}
                activeThreadRef={activeThreadRef}
                {...(props.draftId ? { draftId: props.draftId } : {})}
                {...(props.onOpenChanges ? { onOpenChanges: props.onOpenChanges } : {})}
              />
            ) : null,
          repositories:
            showVersionControl.repositories && density !== "essential" ? (
              <ThreadRepositorySections
                environmentId={props.environmentId}
                threadId={props.threadId}
                projectId={props.projectId}
                isServerThread={props.isServerThread}
                threadCwd={props.gitCwd}
                taskFolder={taskFolder}
                reachesTracked={props.worktreePath === null ? tracksFolders : taskFolder !== null}
                onTaskFolderChange={taskFolderQuery.refresh}
                explainsEmpty={!folderIsRepo}
                showActions={visible.gitActions}
              />
            ) : null,
          relationships:
            !props.draftId && (visible.lineage || visible.sideChats) ? (
              <ThreadDetailsAutoCollapse collapsed={density !== "full"}>
                <ThreadRelationshipsPanel
                  environmentId={props.environmentId}
                  threadId={props.threadId}
                  showLineage={visible.lineage}
                  showSideChats={visible.sideChats}
                />
              </ThreadDetailsAutoCollapse>
            ) : null,
          servers: serverThread ? (
            <ThreadDetailsAutoCollapse collapsed={density !== "full"}>
              <ThreadDetailsProcessesSection
                environmentId={props.environmentId}
                threadId={props.threadId}
                projectId={props.projectId}
                pendingBackgroundTasks={props.pendingBackgroundTasks}
                showTerminals={visible.terminals}
                showServers={!props.draftId && visible.servers}
              />
            </ThreadDetailsAutoCollapse>
          ) : null,
          automations:
            !props.draftId && visible.automations ? (
              <ThreadDetailsAutoCollapse collapsed={density !== "full"}>
                <ThreadAutomationsPanel
                  environmentId={props.environmentId}
                  threadId={props.threadId}
                />
              </ThreadDetailsAutoCollapse>
            ) : null,
          mcp: serverThread ? (
            <ThreadDetailsAutoCollapse collapsed={density !== "full"}>
              <Suspense fallback={null}>
                <ThreadDetailsMcpSection
                  environmentId={props.environmentId}
                  projectId={props.projectId}
                  threadId={props.threadId}
                  harnessInstanceId={props.harnessInstanceId}
                />
              </Suspense>
            </ThreadDetailsAutoCollapse>
          ) : null,
          plans: serverThread ? (
            <ThreadDetailsAutoCollapse collapsed={density === "essential"}>
              <ThreadDetailsTasksSection
                environmentId={props.environmentId}
                threadId={props.threadId}
                plans={props.plans}
                runs={props.runs}
              />
            </ThreadDetailsAutoCollapse>
          ) : null,
          tasks:
            visible.tasks && props.taskList ? (
              <ThreadDetailsTasks plan={props.taskList} compact={density !== "full"} />
            ) : null,
          machineLoad: visible.machineLoad ? (
            <ThreadDetailsMachineLoad environmentId={props.environmentId} />
          ) : null,
          usage: visible.usage ? (
            <ThreadDetailsAutoCollapse collapsed={density === "essential"}>
              <Suspense fallback={null}>
                <ThreadDetailsUsageSection
                  environmentId={props.environmentId}
                  harnesses={props.harnesses}
                  usageLimitSources={props.usageLimitSources}
                  harnessInstanceId={props.usageHarnessInstanceId}
                  model={props.usageModel}
                />
              </Suspense>
            </ThreadDetailsAutoCollapse>
          ) : null,
          context:
            props.context.snapshot && visible.context ? (
              <ThreadDetailsContextSection {...props.context} />
            ) : null,
        };
        return (
          <>
            <div className="group/details-items">
              <ThreadDetailsBlocks
                order={order}
                blocks={blocks}
                density={density}
                versionControlSummary={
                  <VersionControlSummary
                    threadRef={activeThreadRef}
                    gitCwd={offersGit && folderIsRepo && showChanges ? props.gitCwd : null}
                    workspaceMutationId={props.workspaceMutationId}
                    branch={visible.branch ? props.branch : null}
                  />
                }
              />
              {/* Shown only when no section above has content, so an emptied card can be refilled.
                  `:not(:empty)` instead of `>*` makes WebKit restyle the page for each added icon. */}
              <div className="p-2 group-has-[[data-thread-details-block]>*]/details-items:hidden">
                <ThreadDetailsControl
                  size="xs"
                  variant="ghost"
                  part="row"
                  panel
                  onClick={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    setMenuPosition({ x: rect.left, y: rect.bottom });
                  }}
                >
                  <SlidersHorizontalIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
                  <span className={cn("ml-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                    <T>Choose what to show</T>
                  </span>
                </ThreadDetailsControl>
              </div>
            </div>

            <Menu
              open={menuPosition !== null}
              onOpenChange={(open) => !open && setMenuPosition(null)}
            >
              <MenuPopup
                anchor={
                  menuPosition
                    ? {
                        getBoundingClientRect: () =>
                          new DOMRect(menuPosition.x, menuPosition.y, 0, 0),
                      }
                    : undefined
                }
                align="start"
                side="bottom"
              >
                <ThreadDetailsItemsMenuItems />
              </MenuPopup>
            </Menu>
          </>
        );
      }}
    </ThreadDetailsCard>
  );
}
