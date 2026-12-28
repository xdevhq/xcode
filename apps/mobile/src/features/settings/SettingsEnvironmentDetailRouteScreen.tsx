import { errorDisplayMessage } from "@xcode/client-runtime/errors";
import { isHarnessCheckPending } from "@xcode/client-runtime/state/harness-instance-display";
import {
  serverUpdateFailureText,
  refusedUpdateReason,
  splitMoreInfoLink,
} from "@xcode/client-runtime/state/server";
import { T, useGT, useMessages, Var } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { useAtom, useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  AuthHarnessesManageScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type ServerHarness,
} from "@xcode/contracts";
import { settlePromise, squashAtomCommandFailure } from "@xcode/client-runtime/state/runtime";
import { managedUpdatesDenial } from "@xcode/client-runtime/contract-labels";
import { sessionPermissionsUnavailableMessage } from "@xcode/shared/authScopeOptions";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import { AsyncResult } from "effect/reactivity";
import { useRef, useState } from "react";
import { View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { HarnessIcon } from "../../components/HarnessIcon";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession, useEnvironmentScope, readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { ConnectionEnvironmentRow } from "../connection/ConnectionEnvironmentRow";
import { EnvironmentRoutesSection } from "./EnvironmentRoutesSection";
import { OutdatedServerUpdateSection } from "./OutdatedServerUpdateSection";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  canMaintainEnvironment,
  canUpdateEnvironmentHarness,
  supportsEnvironmentUpdate,
} from "./environment-maintenance";
import { environmentReleaseCheckAtom, releaseCheckValue } from "./environmentUpdateCheck";
import { harnessUpdateCheckFailed } from "@xcode/client-runtime/harness-update";
import { ListRow } from "../../components/ui/ListRow";
import { SharedThreadsSection } from "./SharedThreadsSection";

export function SettingsEnvironmentDetailRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
}>) {
  return (
    <EnvironmentDetail
      key={route.params.environmentId}
      environmentId={route.params.environmentId}
    />
  );
}

function EnvironmentDetail({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const connections = useRemoteConnections();
  const environment = connections.connectedEnvironments.find(
    (entry) => entry.environmentId === environmentId,
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const session = useAtomValue(environmentSession.sessionStateValueAtom(environmentId));
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const updateState = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const entry = useAtomValue(environmentPresentations.presentationAtom(environmentId))?.entry;
  const outdated = entry?.serverUpdateRequired === true;
  const updateServer = useAtomCommand(serverEnvironment.updateServer);
  const updateHarness = useAtomCommand(serverEnvironment.updateHarness);
  const refreshHarnesses = useAtomCommand(serverEnvironment.refreshHarnesses);
  const [connectionExpanded, setConnectionExpanded] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const [updatingHarnesses, setUpdatingHarnesses] = useState<
    ReadonlySet<ServerHarness["instanceId"]>
  >(() => new Set());
  const updatingHarnessesRef = useRef(new Set<ServerHarness["instanceId"]>());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [releaseCheck, checkRelease] = useAtom(environmentReleaseCheckAtom(environmentId), {
    mode: "promiseExit",
  });
  const release = releaseCheckValue(releaseCheck);

  const connected = environment?.isEnabled === true && environment.connectionState === "connected";
  const allowed =
    !AsyncResult.isFailure(sessionResult) && canMaintainEnvironment(session, connected);
  const running = updateState.status === "running";
  const harnessBusy =
    config?.harnesses.some(
      (harness) =>
        harness.updateState?.status === "running" || harness.updateState?.status === "queued",
    ) ?? false;
  const canManageHarnesses = useEnvironmentScope(environmentId, AuthHarnessesManageScope);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  // Provider updates run concurrently on the server; only environment-wide actions wait for them.
  const harnessUpdateBlocked = !connected || pending !== null || running;
  const busy = harnessUpdateBlocked || harnessBusy || updatingHarnesses.size > 0;
  const disabled = !allowed || busy;
  const version = config?.environment.serverVersion;
  const checkedRelease = release?.fromVersion === version ? release : null;
  const capabilities = config?.environment.capabilities;
  const managedPolicy = config?.managedPolicy;
  const supportUrl = managedPolicy?.supportUrl;
  // The server refuses checks and installs; say so instead of offering them.
  const updatesDenial = managedUpdatesDenial(managedPolicy, messages);
  const parsedError = error ? splitMoreInfoLink(error) : null;
  const refusal = checkedRelease?.targetVersion
    ? refusedUpdateReason(config, checkedRelease.targetVersion)
    : null;
  const updateFailure =
    updateState.status === "failed"
      ? splitMoreInfoLink(serverUpdateFailureText(updateState, messages))
      : refusal !== null
        ? splitMoreInfoLink(refusal)
        : null;

  async function run(label: string, action: () => Promise<void>) {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(label);
    setError(null);
    setNotice(null);
    const result = await settlePromise(action);
    pendingRef.current = false;
    setPending(null);
    reportFailure(result);
  }

  function reportFailure(result: Awaited<ReturnType<typeof settlePromise>>) {
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`The action could not be completed. Try again.`,
      );
    }
  }

  function requestServerUpdate() {
    const targetVersion = checkedRelease?.targetVersion;
    if (disabled || !targetVersion || !capabilities || !supportsEnvironmentUpdate(capabilities))
      return;
    Dialog.alert(
      environment
        ? gt`Update ${{ environment: environment.environmentLabel }}?`
        : gt`Update environment?`,
      capabilities.serverSelfUpdate === "desktop-managed"
        ? gt`Install ${{ product: "X Code" }} ${{ version: targetVersion }}. The desktop app will close and relaunch. Running threads may be interrupted.`
        : gt`Install ${{ product: "X Code" }} ${{ version: targetVersion }}. The server will restart and reconnect. Running threads may be interrupted.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt({ context: "verb, install an update" })`Update`,
          onPress: () =>
            void run("server", async () => {
              if (
                AsyncResult.isFailure(
                  appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId)),
                ) ||
                !canMaintainEnvironment(
                  appAtomRegistry.get(environmentSession.sessionStateValueAtom(environmentId)),
                  connected,
                )
              )
                return;
              const result = await updateServer({
                environmentId,
                input: { targetVersion },
              });
              if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
              setNotice(gt`Updated to ${{ version: result.value.targetVersion }}.`);
            }),
        },
      ],
    );
  }

  function requestHarnessUpdate(harness: ServerHarness) {
    const instanceId = harness.instanceId;
    if (
      harnessUpdateBlocked ||
      pendingRef.current ||
      updatingHarnessesRef.current.has(instanceId) ||
      !readEnvironmentScope(environmentId, AuthHarnessesManageScope) ||
      !canUpdateEnvironmentHarness(harness)
    )
      return;
    updatingHarnessesRef.current.add(instanceId);
    setUpdatingHarnesses((previous) => new Set(previous).add(instanceId));
    setError(null);
    setNotice(null);
    void settlePromise(async () => {
      const result = await updateHarness({
        environmentId,
        input: { harness: harness.driver, instanceId },
      });
      if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
    }).then((result) => {
      updatingHarnessesRef.current.delete(instanceId);
      setUpdatingHarnesses((previous) => {
        const next = new Set(previous);
        next.delete(instanceId);
        return next;
      });
      reportFailure(result);
    });
  }

  return (
    <SettingsScreen title={environment?.environmentLabel ?? gt`Environment`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!environment ? (
          <Text className="text-base text-foreground-muted">
            <T>This environment is no longer saved on this device.</T>
          </Text>
        ) : (
          <>
            <SettingsSection title={gt`Connection`}>
              <ConnectionEnvironmentRow
                environment={environment}
                expanded={connectionExpanded}
                onToggle={() => setConnectionExpanded((value) => !value)}
                onReconnect={connections.onReconnectEnvironment}
                onRemove={connections.onRemoveEnvironmentPress}
                onSetEnabled={connections.onSetEnvironmentEnabled}
                onSetPinned={connections.onSetEnvironmentPinned}
                onUpdate={connections.onUpdateEnvironment}
              />
              <SettingsSwitchRow
                icon="pin"
                label={gt({ context: "verb, keep the environment at the top" })`Pin`}
                subtitle={gt`Pinned environments come first in environment pickers.`}
                value={environment.isPinned}
                onValueChange={(pinned) =>
                  void connections.onSetEnvironmentPinned(environmentId, pinned)
                }
              />
            </SettingsSection>
            <EnvironmentRoutesSection
              environmentId={environmentId}
              connected={connected}
              onAddRoute={() =>
                navigation.navigate("SettingsEnvironmentNew", { routeFor: environmentId })
              }
            />
            <SettingsSection>
              <ListRow
                icon="person.2"
                label={gt`Sharing & access`}
                description={gt`Clients and pairing links`}
                onPress={() => navigation.navigate("SettingsAccess", { scope: environmentId })}
              />
            </SettingsSection>
            {connected ? <SharedThreadsSection environmentId={environmentId} /> : null}
            {outdated ? (
              <OutdatedServerUpdateSection
                environmentId={environmentId}
                label={environment.environmentLabel}
              />
            ) : !connected ? (
              <Text className="px-2 text-sm text-foreground-muted">
                <T>Connect this environment to manage it.</T>
              </Text>
            ) : !allowed ? (
              <Text className="px-2 text-sm text-foreground-muted">
                {AsyncResult.isFailure(sessionResult) || session === null || !session.authenticated
                  ? sessionPermissionsUnavailableMessage(
                      {
                        connected,
                        failed: AsyncResult.isFailure(sessionResult),
                        rejected:
                          !AsyncResult.isFailure(sessionResult) && session?.authenticated === false,
                      },
                      messages,
                    )
                  : gt`This connection does not have permission to manage the environment.`}
              </Text>
            ) : null}
            {parsedError ? (
              <Text selectable className="px-2 text-sm text-danger-foreground">
                {parsedError.text}
                {parsedError.moreInfoUrl ? (
                  <>
                    {" "}
                    <Text
                      accessibilityRole="link"
                      className="underline"
                      onPress={() => void tryOpenExternalUrl(parsedError.moreInfoUrl!)}
                    >
                      {gt`More info`}
                    </Text>
                  </>
                ) : null}
              </Text>
            ) : null}
            {notice ? <Text className="px-2 text-sm text-foreground-muted">{notice}</Text> : null}
            {config && !outdated ? (
              <>
                <SettingsSection title="X Code">
                  <View className="gap-1 p-4">
                    <Text className="text-base text-foreground">
                      {connected ? (
                        <T>
                          Version <Var>{version}</Var>
                        </T>
                      ) : (
                        gt`Last known host version ${{ version: config.environment.serverVersion }}`
                      )}
                    </Text>
                    {managedPolicy ? (
                      <Text className="text-sm text-foreground-muted">
                        <T>
                          Managed by <Var>{managedPolicy.organization}</Var>
                        </T>
                      </Text>
                    ) : null}
                    {updatesDenial ? (
                      <Text className="text-sm text-foreground-muted">{updatesDenial}</Text>
                    ) : null}
                    {running ? (
                      <Text className="text-sm text-foreground-muted">
                        {updateState.stage === "resuming"
                          ? gt`Restarting and reconnecting…`
                          : gt`Downloading update…`}
                      </Text>
                    ) : updateFailure ? (
                      <Text selectable className="text-sm text-danger-foreground">
                        {updateFailure.text}
                      </Text>
                    ) : null}
                    {checkedRelease && !updatesDenial ? (
                      <Text className="text-sm text-foreground-muted">
                        {checkedRelease.targetVersion
                          ? gt`Version ${{ version: checkedRelease.targetVersion }} is available.`
                          : gt`You are up to date.`}
                      </Text>
                    ) : null}
                    {checkedRelease?.targetVersion &&
                    !updatesDenial &&
                    !supportsEnvironmentUpdate(config.environment.capabilities) ? (
                      <Text className="text-sm text-foreground-muted">
                        {capabilities?.serverSelfUpdate === "desktop-managed"
                          ? gt`Update the desktop app on this machine.`
                          : gt`Update and restart ${{ product: "X Code" }} on this machine.`}
                      </Text>
                    ) : null}
                  </View>
                  {updateFailure?.moreInfoUrl ? (
                    <SettingsActionRow
                      icon="safari"
                      label={gt`More info`}
                      onPress={() => void tryOpenExternalUrl(updateFailure.moreInfoUrl!)}
                    />
                  ) : null}
                  {supportUrl ? (
                    <SettingsActionRow
                      icon="questionmark.bubble"
                      label={gt`Get help from ${{ organization: managedPolicy.organization }}`}
                      onPress={() => void tryOpenExternalUrl(supportUrl)}
                    />
                  ) : null}
                  {updatesDenial ? null : (
                    <SettingsActionRow
                      icon="arrow.clockwise"
                      label={gt`Check for updates`}
                      disabled={disabled}
                      loading={pending === "check"}
                      onPress={() => {
                        if (disabled) return;
                        const fromVersion = config.environment.serverVersion;
                        void run("check", async () => {
                          const exit = await checkRelease(async () => fromVersion);
                          // `run` owns the error message, so a failed lookup rethrows to it.
                          if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
                        });
                      }}
                    />
                  )}
                  {checkedRelease?.targetVersion &&
                  !updatesDenial &&
                  refusal === null &&
                  supportsEnvironmentUpdate(config.environment.capabilities) ? (
                    <SettingsActionRow
                      icon="arrow.up.circle"
                      label={gt`Update to ${{ version: checkedRelease.targetVersion }}`}
                      disabled={disabled}
                      loading={pending === "server" || running}
                      onPress={requestServerUpdate}
                    />
                  ) : null}
                </SettingsSection>
                <SettingsSection title={gt`Harnesses`}>
                  <SettingsActionRow
                    icon="arrow.clockwise"
                    label={gt`Refresh harnesses`}
                    disabled={busy || !canRead}
                    loading={pending === "refresh"}
                    onPress={() => {
                      if (busy || !canRead) return;
                      void run("refresh", async () => {
                        if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
                          return;
                        const result = await refreshHarnesses({
                          environmentId,
                          input: { refreshModels: true, reloadSecrets: true },
                        });
                        if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
                        setNotice(gt`Harness status refreshed.`);
                      });
                    }}
                  />
                  {config.harnesses
                    .filter((harness) => harness.enabled)
                    .map((harness) => (
                      <View key={harness.instanceId}>
                        <View className="gap-1 p-4">
                          <View className="flex-row items-center gap-2">
                            <HarnessIcon
                              harness={harness.driver}
                              iconUrl={harness.iconUrl}
                              size={18}
                            />
                            <Text className="min-w-0 flex-1 text-base font-xcode-medium text-foreground">
                              {harness.displayName ?? harness.driver}
                            </Text>
                          </View>
                          <Text className="text-sm text-foreground-muted">
                            {harness.versionAdvisory?.latestVersion &&
                            !harnessUpdateCheckFailed(
                              harness.versionAdvisory,
                              harness.compatibilityAdvisory,
                            )
                              ? gt`${{
                                  version: harness.installed
                                    ? (harness.version ?? gt`Version unknown`)
                                    : harness.driver !== "acpRegistry" &&
                                        isHarnessCheckPending(harness)
                                      ? gt`Checking…`
                                      : gt`Not installed`,
                                }} · Latest ${{ latest: harness.versionAdvisory.latestVersion }}`
                              : harness.installed
                                ? (harness.version ?? gt`Version unknown`)
                                : harness.driver !== "acpRegistry" && isHarnessCheckPending(harness)
                                  ? gt`Checking…`
                                  : gt`Not installed`}
                          </Text>
                          {harness.updateState && harness.updateState.status !== "idle" ? (
                            <Text
                              selectable
                              className={
                                harness.updateState.status === "failed"
                                  ? "text-sm text-danger-foreground"
                                  : "text-sm text-foreground-muted"
                              }
                            >
                              {harness.updateState.message ??
                                {
                                  queued: gt`Update queued`,
                                  running: gt`Update running`,
                                  succeeded: gt`Update succeeded`,
                                  failed: gt`Update failed`,
                                  unchanged: gt`Update unchanged`,
                                }[harness.updateState.status]}
                            </Text>
                          ) : null}
                          {harnessUpdateCheckFailed(
                            harness.versionAdvisory,
                            harness.compatibilityAdvisory,
                          ) ? (
                            <Text className="text-sm text-foreground-muted">
                              {gt`Could not check for updates`}
                            </Text>
                          ) : null}
                          {harness.compatibilityAdvisory?.message ? (
                            <Text selectable className="text-sm text-foreground-muted">
                              {harness.compatibilityAdvisory.message}
                            </Text>
                          ) : null}
                          {harness.unavailableReason || harness.message ? (
                            <Text selectable className="text-sm text-foreground-muted">
                              {harness.unavailableReason ?? harness.message}
                            </Text>
                          ) : null}
                          {harness.versionAdvisory?.status === "behind_latest" &&
                          !harness.versionAdvisory.canUpdate ? (
                            <Text className="text-sm text-foreground-muted">
                              <T>Update this harness on the environment's machine.</T>
                            </Text>
                          ) : null}
                        </View>
                        {canUpdateEnvironmentHarness(harness) ? (
                          <SettingsActionRow
                            icon="arrow.up.circle"
                            label={gt`Update ${{ harness: harness.displayName ?? harness.driver }}`}
                            disabled={
                              harnessUpdateBlocked ||
                              updatingHarnesses.has(harness.instanceId) ||
                              !canManageHarnesses
                            }
                            loading={updatingHarnesses.has(harness.instanceId)}
                            onPress={() => requestHarnessUpdate(harness)}
                          />
                        ) : null}
                      </View>
                    ))}
                </SettingsSection>
              </>
            ) : null}
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
