import { getFiletypeFromFileName } from "@pierre/diffs";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@xcode/client-runtime/environment";
import type { EnvironmentProject } from "@xcode/client-runtime/state/models";
import {
  ThreadId,
  type ProjectAgentChangesThread,
  type RunId,
  type ScopedThreadRef,
} from "@xcode/contracts";
import { settlePromise } from "@xcode/client-runtime/state/runtime";
import { T, useGT, useMessages } from "gt-react";
import { FolderOpenIcon, GitBranchIcon } from "lucide-react";
import { type CSSProperties, Suspense, lazy, useEffect, useState } from "react";
import { createPortal } from "react-dom";

import {
  type FilesPageProjectRef,
  filesPageProjectKey,
  useFilesPageProjectState,
  useFilesPageStore,
} from "~/filesPageStore";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { RESIZABLE_WIDTH_PROPERTY, useResizableWidth } from "~/hooks/useResizableWidth";
import { readLocalApi } from "~/localApi";
import { useDiffPanelStore } from "~/diffPanelStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { DraftId } from "~/composerDraftStore";
import { primaryServerKeybindingsAtom, serverEnvironment } from "~/state/server";
import { buildThreadRouteParams } from "~/threadRoutes";

import FileBrowserPanel from "../files/FileBrowserPanel";
import { joinHostPath } from "../files/filePath";
import type { FileCursorPosition } from "../files/FilePreviewPanel";
import { RightPanelResizeHandle } from "../preview/RightPanelResizeHandle";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { FilesChangedSection } from "./FilesChangedSection";
import { FilesEditorTabs } from "./FilesEditorTabs";
import { useFilesPageChanges } from "./filesPageChanges";
import { registerFilesPageTarget } from "./filesPageTarget";
import { PanelLayoutControls } from "../chat/PanelLayoutControls";
import { useOpenThreadPage } from "../workflows/WorkflowThreadPane";
import { useTerminalUiStateStore } from "~/terminalUiStateStore";
import { FilesChatThreadPicker, useFilesPageProject } from "./FilesProjectPicker";
import { filesTreeHandle, useFilesSidebarSlot } from "./filesSidebarSlot";
import { useStableCallback } from "~/hooks/useStableCallback";
import { readRightPanelSheetLayout } from "~/hooks/useRightPanelSheetLayout";
import { uncoverTerminalDrawer } from "~/lib/revealThreadTerminal";
import { threadPopoutWindow } from "~/threadPopoutStore";

const FilePreviewPanel = lazy(() => import("../files/FilePreviewPanel"));
const WorkflowThreadPane = lazy(() => import("../workflows/WorkflowThreadPane"));

const CHAT_WIDTH_KEY = "xcode:files-page-chat-width";

/** Every project's files, with an editor, what agents changed, and the last chat beside them. */
export function FilesPage() {
  const { project, projectThreads, chatThreadRef, chatShell } = useFilesPageProject();
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none isolate">
      {project === null ? (
        <div className="flex min-h-0 flex-1 flex-col bg-background text-foreground">
          <div className="m-auto flex max-w-sm flex-col items-center gap-2 p-6 text-center text-sm text-muted-foreground">
            <FolderOpenIcon className="size-6" />
            <T>Add a project to browse and edit its files here.</T>
          </div>
        </div>
      ) : (
        <FilesWorkspace
          key={filesPageProjectKey({ environmentId: project.environmentId, projectId: project.id })}
          project={project}
          chatThreadRef={chatThreadRef}
          chatShell={chatShell}
          projectThreads={projectThreads}
          chatInProject={chatShell !== null && chatShell.worktreePath === null}
        />
      )}
    </SidebarInset>
  );
}

/**
 * The thread details, dock and right sidebar toggles. Details and the terminal belong to the full
 * thread view, so those open the chat's thread; the right sidebar is the chat beside the files.
 */
function FilesPanelControls(props: { readonly chatThreadRef: ScopedThreadRef | null }) {
  const gt = useGT();
  const chatOpen = useFilesPageStore((state) => state.chatOpen);
  const setChatOpen = useFilesPageStore((state) => state.setChatOpen);
  const openThreadPage = useOpenThreadPage();
  const { chatThreadRef } = props;
  return (
    <div className="flex shrink-0 items-center px-1" data-workspace-titlebar-controls>
      <PanelLayoutControls
        showThreadPanelControl={chatOpen && chatThreadRef !== null}
        terminalAvailable={chatThreadRef !== null}
        terminalOpen={false}
        terminalShortcutLabel={null}
        threadPanelOpen={false}
        threadPanelPresentation="inline"
        threadPanelShortcutLabel={null}
        onToggleThreadPanel={() => {
          if (chatThreadRef === null) return;
          useRightPanelStore.getState().setThreadPanelOpen(chatThreadRef, "inline", true);
          openThreadPage(chatThreadRef);
        }}
        rightPanelAvailable={chatThreadRef !== null}
        rightPanelOpen={chatOpen && chatThreadRef !== null}
        rightPanelShortcutLabel={null}
        rightPanelUnavailableLabel={gt`Open a thread first to chat beside your files`}
        onToggleTerminal={() => {
          if (chatThreadRef === null) return;
          // The thread's own window: its drawer can sit behind a maximized panel or a sheet.
          uncoverTerminalDrawer(chatThreadRef, {
            sheetLayout: readRightPanelSheetLayout(threadPopoutWindow(chatThreadRef) ?? window),
          });
          useTerminalUiStateStore.getState().setTerminalOpen(chatThreadRef, true);
          openThreadPage(chatThreadRef);
        }}
        onToggleRightPanel={() => setChatOpen(!chatOpen)}
      />
    </div>
  );
}

function FilesWorkspace(props: {
  readonly project: EnvironmentProject;
  readonly chatThreadRef: ScopedThreadRef | null;
  readonly chatShell: ReturnType<typeof useFilesPageProject>["chatShell"];
  readonly projectThreads: ReturnType<typeof useFilesPageProject>["projectThreads"];
  readonly chatInProject: boolean;
}) {
  const { project } = props;
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const projectRef: FilesPageProjectRef = {
    environmentId: project.environmentId,
    projectId: project.id,
  };
  const environmentId = project.environmentId;
  const cwd = project.workspaceRoot;
  const store = useFilesPageStore();
  const state = useFilesPageProjectState(projectRef);
  const changes = useFilesPageChanges({ ...projectRef, cwd }, messages);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const availableEditors =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.availableEditors ?? [];
  const [savingPaths, setSavingPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [cursor, setCursor] = useState<FileCursorPosition | null>(null);
  // The tree follows the active tab; a folder crumb or "Reveal" points it somewhere else once.
  const [treeReveal, setTreeReveal] = useState<{ path: string | null; id: number }>({
    path: null,
    id: 0,
  });
  const [lineReveal, setLineReveal] = useState<{ path: string; line: number; id: number } | null>(
    null,
  );
  const revealInTree = (path: string | null) =>
    setTreeReveal((current) => ({ path, id: current.id + 1 }));
  const sidebarSlot = useFilesSidebarSlot();
  const chatWidth = useResizableWidth({
    storageKey: CHAT_WIDTH_KEY,
    defaultWidth: 400,
    minWidth: 320,
    maxWidth: 760,
    edge: "left",
  });
  const chatThreadRef = props.chatThreadRef;
  const showChat = store.chatOpen && chatThreadRef !== null;
  // Comments and mentions go to the chat beside the file only when that chat works in this folder.
  const threadRef =
    props.chatInProject && chatThreadRef !== null
      ? chatThreadRef
      : scopeThreadRef(environmentId, ThreadId.make(`files-page:${project.id}`));
  const composerDraftTarget =
    props.chatInProject && chatThreadRef !== null
      ? chatThreadRef
      : DraftId.make(`files-page:${environmentId}:${project.id}`);

  const activePath = state.activePath;
  const openFile = (
    path: string,
    options?: { readonly preview?: boolean; readonly line?: number },
  ) => {
    store.openFile(projectRef, path, { preview: options?.preview ?? false });
    if (options?.line !== undefined) {
      setLineReveal((current) => ({ path, line: options.line ?? 1, id: (current?.id ?? 0) + 1 }));
    }
  };
  const openFileFromPalette = useStableCallback((path: string, line?: number) =>
    openFile(path, line === undefined ? {} : { line }),
  );
  const targetThreadEnvironmentId = threadRef.environmentId;
  const targetThreadId = threadRef.threadId;
  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- tells the command palette's file picker and project search which project this page shows
  useEffect(
    () =>
      registerFilesPageTarget({
        environmentId,
        cwd,
        projectName: project.title,
        threadRef: scopeThreadRef(targetThreadEnvironmentId, targetThreadId),
        openFile: openFileFromPalette,
      }),
    [
      environmentId,
      cwd,
      project.title,
      targetThreadEnvironmentId,
      targetThreadId,
      openFileFromPalette,
    ],
  );
  const activateTab = (path: string) => {
    store.activate(projectRef, path);
    revealInTree(null);
  };
  const showTabMenu = (path: string, position: { x: number; y: number }) => {
    const api = readLocalApi();
    if (!api) return;
    const pinned = state.tabs.find((tab) => tab.path === path)?.pinned === true;
    void settlePromise(async () => {
      const clicked = await api.contextMenu.show(
        [
          { id: "pin", label: pinned ? gt`Unpin` : gt`Pin` },
          { id: "close", label: gt`Close`, separatorBefore: true },
          { id: "close-others", label: gt`Close others` },
          { id: "copy-path", label: gt`Copy path`, separatorBefore: true },
          { id: "reveal", label: gt`Reveal in file tree` },
        ],
        position,
      );
      if (clicked === "pin") store.togglePinned(projectRef, path);
      if (clicked === "close") store.closeTab(projectRef, path);
      if (clicked === "close-others") store.closeOtherTabs(projectRef, path);
      if (clicked === "copy-path") await writeTextToClipboard(joinHostPath(cwd, path));
      if (clicked === "reveal") {
        store.activate(projectRef, path);
        revealInTree(path);
      }
    });
  };
  const openDiff = (thread: ProjectAgentChangesThread, runId: RunId, path: string) => {
    const ref = scopeThreadRef(environmentId, thread.threadId);
    useDiffPanelStore.getState().selectTurn(ref, runId, path);
    useRightPanelStore.getState().open(ref, "diff");
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
      <div className="flex min-h-0 flex-1">
        {sidebarSlot === null
          ? null
          : createPortal(
              <section aria-label={gt`Project files`} className="flex min-h-0 flex-1 flex-col">
                <div
                  className="flex min-h-0 flex-1 flex-col"
                  onDoubleClick={() => {
                    if (state.previewPath !== null) store.keepTab(projectRef, state.previewPath);
                  }}
                >
                  <FileBrowserPanel
                    key={`${environmentId}:${cwd}`}
                    environmentId={environmentId}
                    cwd={cwd}
                    projectName={project.title}
                    selectedPath={treeReveal.path ?? activePath}
                    selectedPathRevealId={treeReveal.id}
                    onOpenFile={(path) => openFile(path, { preview: true })}
                    workspaceMutationId={changes.runKey}
                    gitStatuses={changes.gitStatuses}
                    rowBadges={changes.rowBadges}
                    toolbarHidden
                    handleRef={filesTreeHandle}
                    onEntryMoved={(from, to) => store.renamePath(projectRef, from, to)}
                    onEntryRemoved={(path) => store.removePath(projectRef, path)}
                    onEntriesChanged={changes.refresh}
                  />
                </div>
                <FilesChangedSection
                  agentThreads={changes.agentThreads}
                  gitFiles={changes.gitFiles}
                  activePath={activePath}
                  error={changes.agentChangesError}
                  onOpenFile={(path) => openFile(path)}
                  onOpenDiff={openDiff}
                />
              </section>,
              sidebarSlot,
            )}
        <main className="flex min-h-0 min-w-md flex-1 flex-col">
          <div className="flex h-8 shrink-0 border-b border-border/60">
            <FilesEditorTabs
              tabs={state.tabs}
              previewPath={state.previewPath}
              activePath={activePath}
              savingPaths={savingPaths}
              onActivate={activateTab}
              onKeep={(path) => store.keepTab(projectRef, path)}
              onClose={(path) => store.closeTab(projectRef, path)}
              onContextMenu={showTabMenu}
            />
            {showChat ? null : <FilesPanelControls chatThreadRef={chatThreadRef} />}
          </div>
          {activePath === null ? (
            <div className="m-auto flex max-w-sm flex-col items-center gap-2 p-6 text-center text-sm text-muted-foreground">
              <FolderOpenIcon className="size-6" />
              <T>Pick a file from the tree, or use Go to file in the command palette.</T>
            </div>
          ) : (
            <Suspense fallback={<Spinner className="m-auto" />}>
              <FilePreviewPanel
                key={`${environmentId}:${cwd}`}
                environmentId={environmentId}
                cwd={cwd}
                projectName={project.title}
                projectId={project.id}
                relativePath={activePath}
                threadRef={threadRef}
                composerDraftTarget={composerDraftTarget}
                keybindings={keybindings}
                availableEditors={availableEditors}
                openInShortcutEnabled
                revealLine={lineReveal?.path === activePath ? lineReveal.line : null}
                revealRequestId={lineReveal?.path === activePath ? lineReveal.id : 0}
                onOpenFile={(path) => openFile(path, { preview: true })}
                onNavigateFolder={(folder) => revealInTree(folder)}
                folderTrail={undefined}
                onPendingChange={(path, pending) => {
                  setSavingPaths((current) => {
                    const next = new Set(current);
                    if (pending) next.add(path);
                    else next.delete(path);
                    return next;
                  });
                  // Editing a preview tab keeps it, as a double click would.
                  if (pending && path === state.previewPath) store.keepTab(projectRef, path);
                }}
                selectedFilePending={savingPaths.has(activePath)}
                workspaceMutationId={changes.runKey}
                explorerHidden
                workspaceScoped
                onCursorChange={setCursor}
              />
            </Suspense>
          )}
          <FilesStatusBar
            path={activePath}
            cursor={cursor}
            saving={activePath !== null && savingPaths.has(activePath)}
            branch={changes.branch}
          />
        </main>
        {showChat && chatThreadRef !== null ? (
          <aside
            aria-label={gt`Chat`}
            className="relative flex min-h-0 min-w-72 shrink flex-col border-l border-border/60"
            style={
              {
                [RESIZABLE_WIDTH_PROPERTY]: `${chatWidth.width}px`,
                width: `var(${RESIZABLE_WIDTH_PROPERTY})`,
              } as CSSProperties
            }
          >
            <RightPanelResizeHandle handlers={chatWidth.handlers} label={gt`Resize chat`} />
            <div className="flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 pl-4">
              {props.chatShell === null ? null : (
                <FilesChatThreadPicker
                  project={project}
                  threads={props.projectThreads}
                  current={props.chatShell}
                />
              )}
              <div className="ml-auto flex h-full items-center pr-2">
                <FilesPanelControls chatThreadRef={chatThreadRef} />
              </div>
            </div>
            <Suspense fallback={<Spinner className="m-auto" />}>
              <WorkflowThreadPane
                key={`${chatThreadRef.environmentId}:${chatThreadRef.threadId}`}
                viaEnvironmentId={chatThreadRef.environmentId}
                threadRef={chatThreadRef}
                composerContextStrip
              />
            </Suspense>
          </aside>
        ) : null}
      </div>
    </div>
  );
}

function FilesStatusBar(props: {
  readonly path: string | null;
  readonly cursor: FileCursorPosition | null;
  readonly saving: boolean;
  readonly branch: string | null;
}) {
  const gt = useGT();
  const language = props.path === null ? null : getFiletypeFromFileName(props.path);
  return (
    <footer className="flex h-6 shrink-0 items-center gap-4 border-t border-border/60 px-3 text-2xs whitespace-nowrap text-muted-foreground tabular-nums">
      {props.path !== null && props.cursor !== null ? (
        <span>
          {gt`Ln ${{ line: props.cursor.line }}, Col ${{ column: props.cursor.column }}`}
          {props.cursor.selectedLines > 0
            ? ` · ${gt`${{ count: props.cursor.selectedLines }} lines selected`}`
            : ""}
        </span>
      ) : null}
      {language !== null && language !== "text" ? <span>{language}</span> : null}
      {props.path !== null ? (
        <span className={props.saving ? "text-warning" : undefined}>
          {props.saving ? gt`Saving…` : gt`Saved`}
        </span>
      ) : null}
      {props.branch !== null ? (
        <span className="ml-auto flex min-w-0 items-center gap-1">
          <GitBranchIcon className="size-3 shrink-0" />
          <span className="truncate">{props.branch}</span>
        </span>
      ) : null}
    </footer>
  );
}
