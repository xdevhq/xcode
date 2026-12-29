import { useAtomValue } from "@effect/atom-react";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import {
  canManageHarnessAccount,
  classifyHarnessEnvironmentAccess,
  describeHarnessInstance,
  isHarnessSwitchFixed,
  harnessEnvironmentUnavailableText,
  harnessInstanceRemovalPrompt,
  readCodexSetupMode,
  resolveRemoteOperateAccess,
  selectedProjectIds,
  withHarnessAccentColor,
  withHarnessEnabled,
} from "@xcode/client-runtime/harness-instance-settings";
import { describeCodexSwitch } from "@xcode/client-runtime/codex-cli-switch";
import {
  applyHarnessDraft,
  clearedHarnessDraft,
  EMPTY_HARNESS_DRAFT,
  hasHarnessDraft,
  type HarnessInstanceDraft,
  harnessDraftProblems,
  type HarnessTextId,
  savedHarnessText,
  withHarnessDraftArguments,
  withHarnessDraftText,
} from "@xcode/client-runtime/harness-instance-draft";
import {
  getHarnessRestartNotice,
  isHarnessUpdateActive,
} from "@xcode/client-runtime/harness-update";
import { harnessPageStatus } from "@xcode/client-runtime/harness-page-text";
import { normalizeHarnessAccentColor } from "@xcode/client-runtime/state/harness-instance-display";
import type { EnvironmentId } from "@xcode/contracts/baseSchemas";
import type { HarnessInstanceId } from "@xcode/contracts";
import { harnessSecretSettings } from "@xcode/client-runtime/harness-secret-forms";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, type RefObject, useRef, useState } from "react";
import { Keyboard, type ScrollViewInstance, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import type { AppBarConfirm } from "../../components/ui/AppBar.types";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { useEnvironments } from "../../state/environments";
import { environmentSession } from "../../state/session";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { useReasonAlert } from "./components/ProblemRow";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  HarnessConfigSections,
  HarnessEnvironmentSection,
  harnessSignInKeyRow,
} from "./HarnessFields";
import { HarnessModelsRow } from "./HarnessModelsRow";
import { HarnessSecretSheet, HarnessVariableSheet } from "./HarnessSecretSheets";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { leaveSettingsPage, pushSettingsPage } from "./settings-navigation";
import { HarnessAccount } from "./HarnessAccount";
import { HarnessProgramSection, HarnessVersionSection } from "./HarnessProgram";
import { HarnessUsageAccess, HarnessUsageLimits } from "./HarnessUsageAccess";
import { useHarnessInstanceEditor } from "./useHarnessInstanceEditor";
import { ColorRow } from "../../components/ui/ColorRow";
import { HarnessStatusDot } from "./components/HarnessStatusDot";

export function SettingsHarnessRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly instanceId: HarnessInstanceId;
}>) {
  const { environmentId, instanceId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const navigation = useNavigation();
  // Held here so a dropped connection, which replaces the page below, keeps what was typed.
  const [draft, setDraft] = useState(EMPTY_HARNESS_DRAFT);
  const guarded = hasHarnessDraft(draft);
  const leavingRef = useRef(false);
  usePreventRemove(guarded, ({ data }) => {
    if (leavingRef.current) {
      navigation.dispatch(data.action);
      return;
    }
    Dialog.alert(
      gt`Discard changes?`,
      gt`Your unsaved changes will be lost.`,
      [
        { text: gt`Keep editing`, style: "cancel" },
        {
          text: gt`Discard changes`,
          style: "destructive",
          onPress: () => navigation.dispatch(data.action),
        },
      ],
      { cancelable: true },
    );
  });
  if (!environment) {
    return (
      <HarnessPage title={gt`Harness`} guarded={guarded}>
        <Notice
          title={gt`Device unavailable`}
          description={gt`This environment is no longer saved on this device.`}
        />
      </HarnessPage>
    );
  }
  const access = classifyHarnessEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess: resolveRemoteOperateAccess({
      session: AsyncResult.getOrElse(session, () => null),
      isPending: session.waiting,
      hasError: session._tag === "Failure",
    }),
  });
  if (
    (access.kind !== "editable" && access.kind !== "read-only") ||
    environment.serverConfig === null
  ) {
    const { title, description, error } = harnessEnvironmentUnavailableText(
      access.kind === "editable" || access.kind === "read-only"
        ? { kind: "loading", reason: "config" }
        : access,
      environment,
      m,
    );
    return (
      <HarnessPage title={gt`Harness`} guarded={guarded}>
        <Notice title={title} description={description} error={error} />
      </HarnessPage>
    );
  }
  return (
    <HarnessDetail
      key={`${environmentId}:${instanceId}`}
      environment={{ ...environment, serverConfig: environment.serverConfig }}
      instanceId={instanceId}
      readOnly={access.kind === "read-only"}
      draft={draft}
      setDraft={setDraft}
      leavingRef={leavingRef}
    />
  );
}

function HarnessPage({
  title,
  guarded,
  confirm,
  scroll,
  children,
}: {
  readonly title: string;
  readonly guarded: boolean;
  readonly confirm?: AppBarConfirm | undefined;
  readonly scroll?: RefObject<ScrollViewInstance | null>;
  readonly children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  return (
    // Native Back pops before removal guards; a bar action lets the guard run first.
    <SettingsScreen title={title} guardBack={guarded} confirm={confirm}>
      <ScreenScrollView
        ref={scroll}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {children}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function Notice(props: {
  readonly title: string;
  readonly description: string;
  readonly error?: string | null;
}) {
  return (
    <View className="gap-1 px-2">
      <Text className="text-base text-foreground">{props.title}</Text>
      <Text className="text-sm text-foreground-muted">{props.description}</Text>
      {props.error ? (
        <Text selectable className="text-sm text-foreground-muted">
          {props.error}
        </Text>
      ) : null}
    </View>
  );
}

function HarnessDetail(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: HarnessInstanceId;
  readonly readOnly: boolean;
  readonly draft: HarnessInstanceDraft;
  readonly setDraft: (update: (draft: HarnessInstanceDraft) => HarnessInstanceDraft) => void;
  readonly leavingRef: RefObject<boolean>;
}) {
  const { environment, instanceId, readOnly, draft, setDraft, leavingRef } = props;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const project = projectGroups.find((group) => group.key === selectedProjectKey);
  const projectIds = selectedProjectIds(
    projectGroups,
    selectedProjectKey,
    environment.environmentId,
  );
  const {
    row,
    harnesses,
    pending,
    save,
    saveNow,
    remove,
    canSetProjectEnabled,
    setProjectEnabled,
  } = useHarnessInstanceEditor(environment, instanceId, projectIds);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sheet, setSheet] = useState<
    | { readonly kind: "secret"; readonly id: string }
    | { readonly kind: "variable"; readonly name: string | null }
    | null
  >(null);
  const showReason = useReasonAlert();
  const scroll = useRef<ScrollViewInstance | null>(null);
  const sectionTops = useRef(new Map<HarnessTextId, number>());
  const barOverlap = useBarOverlap();
  if (!row) {
    return (
      <HarnessPage title={gt`Harness`} guarded={hasHarnessDraft(draft)}>
        <Text className="px-2 text-foreground-muted">
          {gt`This harness is no longer available on this device.`}
        </Text>
      </HarnessPage>
    );
  }
  const description = describeHarnessInstance(
    { config: environment.serverConfig, harnesses, row, projectIds },
    m,
  );
  const { instance, name, harness } = description;
  const { projectScoped, projectDenial } = description.enablement;
  // Everything but the switch belongs to the environment, so a selected project locks it.
  const locked = readOnly || projectScoped;
  const disabled = locked || pending;
  const textLocked = locked || saving;
  const problems = attempted ? harnessDraftProblems(draft, description) : new Set<HarnessTextId>();
  const changed = hasHarnessDraft(draft);
  const changeText = (id: HarnessTextId, text: string) =>
    setDraft((current) => withHarnessDraftText(current, instance, id, text));
  const pickColor = (color: string | undefined) =>
    saveNow(withHarnessAccentColor(instance, color ?? ""));
  const saveDraft = async () => {
    Keyboard.dismiss();
    if (disabled) return;
    const [first] = harnessDraftProblems(draft, description);
    setAttempted(first !== undefined);
    if (first !== undefined) {
      const top = sectionTops.current.get(first) ?? 0;
      scroll.current?.scrollTo({ y: Math.max(0, top - 16) - barOverlap });
      return;
    }
    setSaving(true);
    const saved = await saveNow(applyHarnessDraft(draft, description));
    setSaving(false);
    if (saved) setDraft(clearedHarnessDraft);
  };
  const placeSection = (id: HarnessTextId, top: number) => {
    sectionTops.current.set(id, top);
  };
  const secret =
    sheet?.kind === "secret"
      ? harnessSecretSettings(description).find((setting) => setting.id === sheet.id)
      : undefined;
  const closeSheet = () => setSheet(null);
  const managedCodex = row.driver === "codex" && readCodexSetupMode(instance.config) === "managed";
  const codexSwitch = describeCodexSwitch(
    { instanceId, instance, harness, policy: environment.serverConfig?.managedPolicy },
    environment.label,
    m,
  );
  const confirmCodexSwitch = ({
    label,
    question,
    consequence,
    next,
  }: NonNullable<NonNullable<typeof codexSwitch>["action"]>) => {
    void Dialog.confirm({
      title: question,
      message: consequence,
      confirmText: label,
      onConfirm: () => void saveNow(next),
    });
  };

  const confirmRemoval = () => {
    const { question, consequence } = harnessInstanceRemovalPrompt(row, m);
    void Dialog.confirm({
      title: question,
      message: consequence,
      confirmText: row.isDefault
        ? gt({ context: "verb, restore the default settings" })`Reset`
        : gt`Remove`,
      destructive: true,
      onConfirm: () => {
        void remove().then((removed) => {
          if (!removed) return;
          setDraft(clearedHarnessDraft);
          if (!row.isDefault && navigation.isFocused()) {
            leavingRef.current = true;
            leaveSettingsPage(navigation, workspaceHasColumns(), "SettingsHarnessAccounts");
          }
        });
      },
    });
  };

  const enableLocked =
    pending || (projectScoped ? projectDenial !== undefined || !canSetProjectEnabled : readOnly);
  const { enablementNote, enableDenial, enablement } = description;
  // Off in some checkouts only: the switch can still turn off the rest.
  const denied = !enablement.enabled && !enablement.mixed && enableDenial !== undefined;
  const status = harnessPageStatus(harness, enablement, instance.config, m);
  const signInKey = harnessSignInKeyRow({
    description,
    disabled,
    onOpenSecret: ({ id }) => setSheet({ kind: "secret", id }),
  });
  const restartNotice =
    harness && enablement.enabled && !isHarnessUpdateActive(harness)
      ? getHarnessRestartNotice(harness)
      : null;
  const footer = [
    restartNotice,
    readOnly
      ? gt`This session can view ${{ environment: environment.label }}'s harnesses but can't change their settings.`
      : undefined,
    denied
      ? enableDenial
      : (enablementNote ??
        (projectScoped && project !== undefined
          ? gt`Changes apply only to ${{ project: project.label }}.`
          : undefined)),
    projectScoped
      ? gt`The settings below apply to the whole environment. Select All projects to change them.`
      : undefined,
  ]
    .filter(Boolean)
    .join("\n");
  const color = normalizeHarnessAccentColor(instance.accentColor);

  return (
    <>
      <HarnessPage
        title={name}
        guarded={changed}
        scroll={scroll}
        confirm={
          changed && !locked
            ? { label: gt`Save`, loading: pending, onPress: () => void saveDraft() }
            : undefined
        }
      >
        <SettingsSection title={environment.label} separated footer={footer || undefined}>
          {status.full === null ? (
            <ListRowLayout
              mark={<HarnessStatusDot tone={status.dot} />}
              label={status.text}
              detail={description.versionLabel ?? undefined}
            />
          ) : (
            <ListRow
              mark={<HarnessStatusDot tone={status.dot} />}
              label={status.text}
              detail={description.versionLabel ?? undefined}
              problem={status.line ?? undefined}
              oneLine
              onPress={() => showReason(status.text, status.full!)}
            />
          )}
          <SettingsSwitchRow
            label={gt({ context: "setting state" })`Enabled`}
            value={enablement.enabled}
            disabled={enableLocked || denied || isHarnessSwitchFixed(row.driver)}
            onValueChange={(enabled) =>
              projectScoped
                ? setProjectEnabled(enabled && enableDenial === undefined)
                : void saveNow(withHarnessEnabled(instance, enabled))
            }
          />
          {enablement.overridden ? (
            <ListActionRow
              icon="arrow.uturn.backward"
              label={gt`Reset to the device setting`}
              detail={
                enablement.deviceEnabled
                  ? gt({ context: "setting state" })`On`
                  : gt({ context: "setting state" })`Off`
              }
              disabled={enableLocked}
              onPress={() => setProjectEnabled(undefined)}
            />
          ) : null}
        </SettingsSection>
        {harness ? (
          <HarnessVersionSection
            environment={environment}
            harness={harness}
            enabled={enablement.enabled || enablement.mixed}
            locked={locked}
          />
        ) : null}
        {!locked && harness && canManageHarnessAccount(harness) ? (
          <HarnessAccount environment={environment} harness={harness} signInKey={signInKey} />
        ) : signInKey === null ? null : (
          <SettingsSection title={gt`Account`} footer={signInKey.footer}>
            {signInKey.row}
          </SettingsSection>
        )}
        {codexSwitch === null ? null : (
          <SettingsSection title={codexSwitch.title} footer={codexSwitch.description}>
            <ListActionRow
              label={codexSwitch.action?.label ?? gt`Update required`}
              disabled={disabled || codexSwitch.action === null}
              onPress={() => {
                if (codexSwitch.action !== null) confirmCodexSwitch(codexSwitch.action);
              }}
            />
          </SettingsSection>
        )}
        <HarnessUsageAccess
          instance={instance}
          disabled={disabled}
          onApply={(next) => void saveNow(next)}
        />
        <HarnessUsageLimits
          environment={environment}
          harness={harness}
          harnesses={harnesses}
          disabled={disabled}
        />
        {harness?.nativeSessions?.canList === true ? (
          <SettingsSection>
            <SettingsRow
              icon="bubble.left.and.bubble.right"
              label={gt`Native sessions`}
              onPress={() =>
                pushSettingsPage(navigation, "SettingsHarnessSessions", {
                  environmentId: environment.environmentId,
                  instanceId,
                  ...(projectIds?.[0] === undefined ? {} : { projectId: projectIds[0] }),
                })
              }
            />
          </SettingsSection>
        ) : null}
        {managedCodex ? null : (
          <HarnessProgramSection
            environment={environment}
            harness={harness}
            config={instance.config}
            enabled={enablement.enabled}
            locked={locked}
          />
        )}
        {managedCodex ? (
          <HarnessProgramSection
            environment={environment}
            harness={harness}
            config={instance.config}
            enabled={enablement.enabled}
            locked={locked}
          />
        ) : description.definition === undefined ? (
          <SettingsSection
            title={gt`Runtime`}
            footer={
              (row.driver === "grok" ? harness?.unavailableReason : undefined) ??
              gt`This harness uses ${{ driver: String(row.driver) }}, which this version of X Code doesn't include. Its settings are kept.`
            }
          >
            <ListRowLayout label={gt`Driver`} detail={String(row.driver)} />
          </SettingsSection>
        ) : (
          <HarnessConfigSections
            description={description}
            locked={textLocked}
            disabled={disabled}
            draft={draft}
            problems={problems}
            onPlaceSection={placeSection}
            onOpenSecret={({ id }) => setSheet({ kind: "secret", id })}
            onChangeText={changeText}
            onChangeArguments={(rows) =>
              setDraft((current) => withHarnessDraftArguments(current, instance, rows))
            }
            onApply={(next) => void saveNow(next)}
          />
        )}
        <HarnessModelsRow
          environment={environment}
          description={description}
          harnesses={harnesses}
        />
        <HarnessEnvironmentSection
          description={description}
          disabled={disabled}
          onOpenVariable={(variable) => setSheet({ kind: "variable", name: variable })}
        />
        <SettingsSection title={gt`Appearance`} separated>
          <ListInputRow
            label={gt`Name`}
            accessibilityLabel={gt`Display name`}
            placeholder={description.definition?.label ?? gt`Harness name`}
            value={draft.texts.displayName ?? savedHarnessText(instance, "displayName")}
            keyboard="verbatim"
            disabled={textLocked}
            onChangeText={(text) => changeText("displayName", text)}
          />
          <ColorRow
            label={gt`Accent color`}
            value={color}
            canClear
            disabled={disabled}
            saves
            onPick={pickColor}
          />
        </SettingsSection>
        {row.isDefault && row.explicitInstance === undefined ? null : (
          <SettingsSection footer={description.removalDenial}>
            <ListActionRow
              icon={row.isDefault ? "arrow.uturn.backward" : "trash"}
              tone="danger"
              label={row.isDefault ? gt`Reset to defaults` : gt`Remove harness`}
              disabled={disabled || description.removalDenial !== undefined}
              onPress={confirmRemoval}
            />
          </SettingsSection>
        )}
      </HarnessPage>
      {secret ? (
        <HarnessSecretSheet
          key={secret.id}
          environment={environment}
          setting={secret}
          onSave={save}
          onClose={closeSheet}
        />
      ) : sheet?.kind === "variable" ? (
        <HarnessVariableSheet
          environment={environment}
          description={description}
          name={sheet.name}
          onSave={save}
          onClose={closeSheet}
        />
      ) : null}
    </>
  );
}
