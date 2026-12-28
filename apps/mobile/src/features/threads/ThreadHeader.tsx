import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { Platform, View } from "react-native";
import type { EnvironmentThreadShell } from "@xcode/client-runtime/state/shell";
import {
  threadTitleSnoozes,
  threadTitleActions,
  threadTitleDeadline,
} from "@xcode/client-runtime/state/thread-list";
import { AuthOrchestrationOperateScope, EnvironmentId, ThreadId } from "@xcode/contracts";
import { AsyncResult } from "effect/reactivity";

import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { shellEnvironment } from "../../state/shell";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/session";
import { useNowAfter } from "../../lib/clock";
import { useThreadListActions } from "../home/useThreadListActions";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { useThreadListNow } from "./use-thread-list-now";
import { useAtomCommand } from "../../state/use-atom-command";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import { ScreenHeaderButton } from "../../components/ui/ScreenHeaderButton";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import type { ThreadInspectorMode } from "./thread-inspector-navigation";
import { useAgentThreadLink } from "../assistants/useAgentThreadLink";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import {
  threadTerminalMenu,
  useThreadGitMenuDefinition,
  useThreadGitPanelItems,
  type ThreadGitControlsProps,
} from "./ThreadGitControls";
import type { ThreadToolAction } from "./thread-tools-panel";
import { ThreadToolsPanel } from "./ThreadToolsPanel";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useCanShareWithGuest } from "./useCanShareWithGuest";
import { atomCommandFailureMessage } from "@xcode/client-runtime/state/runtime";

export function ThreadHeader(props: {
  readonly thread?: EnvironmentThreadShell;
  readonly title: string;
  readonly subtitle: string;
  readonly subtitleAccent?: boolean;
  readonly gitControls: ThreadGitControlsProps;
  readonly activityMenu?: AppBarMenu | null;
  readonly onReturnToThread?: () => void;
  readonly draft?: boolean;
  readonly hasThreadCwd: boolean;
  readonly cwd: string | null;
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenFilesInspector: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const goBack = useWorkspaceBackNavigation();
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(String(props.gitControls.environmentId));
  const threadId = ThreadId.make(String(props.gitControls.threadId));
  const { layout, toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const gitPanelItems = useThreadGitPanelItems(props.gitControls);
  const projectId = useThreadSelection().selectedThread?.projectId ?? null;
  const agentLink = useAgentThreadLink(environmentId, threadId);
  const [toolsOpen, setToolsOpen] = useState(false);
  // Phones move Files, Terminal and History into the tools panel; columns keep the inspector.
  const compact = !layout.usesSplitView;
  const canShareWithGuest = useCanShareWithGuest(props.draft ? null : environmentId);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const thread = !denied && serverConfig ? props.thread : undefined;
  const triage = useThreadListActions();
  const [customFor, setCustomFor] = useState<string | null>(null);
  const listNow = useThreadListNow(thread ? [thread] : []);
  const gateNow = useNowAfter(threadTitleDeadline(thread ?? null));
  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  const menu = thread && threadTitleActions(thread, now);
  const snoozeKey = thread && menu?.snooze ? `${environmentId}:${thread.id}` : null;
  if (customFor !== null && customFor !== snoozeKey) setCustomFor(null);
  const titleMenu: AppBarMenuItem[] = [];
  if (thread && menu && serverConfig) {
    const pin = menu.pin;
    titleMenu.push({
      id: pin,
      ...(pin === "pinThread"
        ? { title: gt({ context: "verb, thread action" })`Pin`, icon: "pin" }
        : { title: gt({ context: "verb, thread action" })`Unpin`, icon: "pin.slash" }),
      onPress: () => void triage[pin](thread),
    });
    if (snoozeKey) {
      const date = new Date(now);
      const choices = threadTitleSnoozes(date, serverConfig.settings.snoozePresets, m);
      titleMenu.push({
        id: `${snoozeKey}:${date.toDateString()}`,
        title: gt`Snooze until`,
        icon: "clock",
        items: [
          ...choices.map(({ pick, ...item }) => ({
            ...item,
            onPress: () => {
              const until = pick();
              if (until) void triage.snoozeThread(thread, until);
              else
                Dialog.alert(
                  gt`Could not snooze thread`,
                  gt`That snooze time has passed. Choose another time.`,
                );
            },
          })),
          {
            id: "custom",
            title: gt({ context: "custom snooze time" })`Custom…`,
            onPress: () => setCustomFor(snoozeKey),
          },
        ],
      });
    }
    const id = menu.primary;
    const action =
      id === "unsnoozeThread"
        ? { title: gt`Wake thread`, icon: "clock" }
        : id === "unsettleThread"
          ? {
              title: gt({ context: "verb, thread action" })`Un-settle`,
              icon: "arrow.uturn.backward",
            }
          : { title: gt({ context: "verb, thread action" })`Settle`, icon: "checkmark" };
    titleMenu.push({ id, ...action, onPress: () => void triage[id](thread) });
  }
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
  const openHistory = () => navigation.navigate("ThreadHistory", { environmentId, threadId });
  const agentAction: AppBarAction | null =
    agentLink === null
      ? null
      : {
          accessibilityLabel: agentLink.label,
          icon: "person.crop.circle",
          onPress: agentLink.open,
        };
  const toolsAction: AppBarAction = {
    accessibilityLabel: gt`Open tools`,
    icon: "sidebar.right",
    separateBackground: false,
    onPress: () => setToolsOpen(true),
  };
  // The iOS header toolbar lays out right to left, so the first action sits at the far edge.
  const toolsFirst = compact && Platform.OS === "ios";
  const detailsAction: AppBarAction | null = props.draft
    ? null
    : {
        accessibilityLabel: gt`Thread details`,
        icon: "info.circle",
        separateBackground: false,
        onPress: () => navigation.navigate("ThreadLiveDetails", { environmentId, threadId }),
      };
  const compactActions = [
    ...(toolsFirst ? [toolsAction] : []),
    ...(detailsAction === null ? [] : [detailsAction]),
  ];
  const actions: AppBarAction[] = compact
    ? [...compactActions, ...(agentAction === null ? [] : [agentAction])]
    : [
        ...(props.hasThreadCwd
          ? [
              {
                accessibilityLabel: filesVisible ? gt`Close files` : gt`Open files`,
                icon: "folder",
                selected: filesVisible,
                disabled: !props.gitControls.canOpenFiles,
                separateBackground: false,
                onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
              } satisfies AppBarAction,
            ]
          : []),
        ...(agentAction === null ? [] : [agentAction]),
        { accessibilityLabel: gt`Thread history`, icon: "clock", onPress: openHistory },
      ];
  if (props.cwd && serverConfig?.availableEditors.includes("devin")) {
    actions.push({
      accessibilityLabel: gt`Open in ${{ editor: "Devin" }}`,
      icon: "desktopcomputer",
      subtitle: serverConfig.environment.label,
      overflowOnly: true,
      disabled: !canOperate,
      onPress: async () => {
        if (!props.cwd || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
          return;
        const result = await openInEditor({
          environmentId,
          input: { cwd: props.cwd, editor: "devin" },
        });
        if (AsyncResult.isFailure(result)) {
          Dialog.alert(gt`Open in ${{ editor: "Devin" }}`, atomCommandFailureMessage(result, m));
        }
      },
    });
  }
  // Phones list Git in the tools panel; the header slot opens the thread details instead.
  const headerGitMenu = compact ? null : gitMenu;
  const threadMenu =
    headerGitMenu && props.activityMenu
      ? { ...headerGitMenu, items: [...props.activityMenu.items, ...headerGitMenu.items] }
      : (headerGitMenu ?? props.activityMenu);
  const menus = [threadMenu, compact ? null : threadTerminalMenu(props.gitControls, m)].filter(
    (menu): menu is AppBarMenu => menu != null,
  );

  const runTool = (action: ThreadToolAction) => {
    const controls = props.gitControls;
    if (action.type === "terminal") controls.onOpenTerminal(action.terminalId);
    else if (action.type === "new-terminal") controls.onOpenNewTerminal();
    else if (action.type === "script") void controls.onRunProjectScript(action.script);
    else if (action.type === "files") {
      if (props.draft) props.onOpenFilesInspector();
      else navigation.navigate("ThreadFiles", { environmentId, threadId });
    } else if (action.type === "browser")
      navigation.navigate("ThreadBrowserPreview", { environmentId, threadId });
    else if (action.type === "device")
      navigation.navigate("ThreadDevicePreview", { environmentId, threadId });
    else if (action.type === "project") {
      if (projectId !== null)
        navigation.navigate("ProjectWork", {
          environmentId: String(environmentId),
          projectId: String(projectId),
          section: action.section,
        });
    } else if (action.type === "git") findGitItem(gitPanelItems, action.itemId)?.onPress();
    else if (action.type === "guest-share")
      navigation.navigate("ThreadGuestShare", { environmentId, threadId });
    else if (action.type === "resources")
      navigation.navigate("SettingsThreadResources", { environmentId, threadId });
    else openHistory();
  };

  const bar = (
    <>
      <AppBar
        title={props.title}
        titleMenu={{ items: titleMenu, paneWidth: panes.contentPaneWidth }}
        subtitle={props.subtitle}
        subtitleAccent={props.subtitleAccent}
        onBackToList={goBack}
        backInSplitView={
          props.onReturnToThread
            ? {
                accessibilityLabel: gt`Return to chat`,
                icon: "chevron.left",
                onPress: props.onReturnToThread,
              }
            : undefined
        }
        actions={actions}
        menus={menus}
        trailing={
          compact && !toolsFirst ? (
            <ScreenHeaderButton
              accessibilityLabel={gt`Open tools`}
              icon="sidebar.right"
              separateBackground={false}
              onPress={() => setToolsOpen(true)}
            />
          ) : undefined
        }
        hideBottomBorder
      />
      {compact && toolsOpen ? (
        <ThreadToolsPanel
          environmentId={environmentId}
          threadId={threadId}
          tools={{
            hasThread: props.gitControls.hasThread !== false,
            canOpenTerminal: props.gitControls.canOpenTerminal,
            canOperateTerminal: props.gitControls.canOperateTerminal,
            terminalSessions: props.gitControls.terminalSessions,
            projectScripts: props.gitControls.projectScripts,
            hasFiles: props.hasThreadCwd,
            canOpenFiles: props.gitControls.canOpenFiles,
            gitItems: gitPanelItems,
            hasProject: projectId !== null,
            canShareWithGuest,
          }}
          onSelect={runTool}
          onClosed={() => setToolsOpen(false)}
        />
      ) : null}
    </>
  );
  if (!thread || !customFor || customFor !== snoozeKey) return bar;
  return (
    <>
      {bar}
      <View style={{ position: "absolute", top: 0, left: 0, right: 0, height: 1 }}>
        <CustomSnoozeSheet
          onClose={() => setCustomFor(null)}
          onSnooze={(until) => void triage.snoozeThread(thread, until)}
        />
      </View>
    </>
  );
}

function findGitItem(
  items: ReadonlyArray<AppBarMenuItem>,
  id: string,
): Extract<AppBarMenuItem, { onPress: () => void }> | null {
  for (const item of items) {
    if ("items" in item) {
      const found = findGitItem(item.items, id);
      if (found !== null) return found;
    } else if (item.id === id) return item;
  }
  return null;
}
