import { useMessages, T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { HarnessIcon } from "../../components/HarnessIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { newHarnessEnvironments, newHarnessOptions } from "@xcode/client-runtime/new-harness";
import {
  type HarnessAccountRow,
  harnessCellKey,
  harnessRowNote,
  harnessesReadOnlyNote,
  harnessRowVersion,
} from "@xcode/client-runtime/harnesses-matrix";
import { useNavigation } from "@react-navigation/native";
import { EnvironmentMatrix } from "./components/EnvironmentMatrix";
import { AddHarnessSheet } from "./AddHarnessSheet";
import { TextGeneratorsSection } from "./TextGeneratorsSection";
import { HarnessesAdvancedSection } from "./HarnessesAdvancedSection";
import { UpdateAllHarnesses } from "./UpdateAllHarnesses";
import { useHarnessAccounts } from "./harnesses";
import { pushSettingsPage } from "./settings-navigation";
import { UsageSourcesSection } from "./UsageSourcesSection";

/** Settings → Harnesses: every account once, with its state on each environment. */
export function SettingsHarnessAccountsRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { scopeConfigPending } = useSettingsEnvironmentFilter();
  const { environments, online, rows, projectSelected } = useHarnessAccounts();
  const { featured, more, agents } = newHarnessOptions(
    newHarnessEnvironments(online, projectSelected),
  );
  const canAdd = featured.length + more.length + agents.length > 0;
  const readOnly = harnessesReadOnlyNote(online);
  const [adding, setAdding] = useState(false);
  const insets = useSafeAreaInsets();
  const open = (row: HarnessAccountRow) => {
    const [cell, ...others] = row.cells;
    if (cell !== undefined && others.length === 0) {
      pushSettingsPage(navigation, "SettingsHarness", {
        environmentId: cell.environment.environmentId,
        instanceId: cell.instance.instanceId,
      });
    } else {
      pushSettingsPage(navigation, "SettingsHarnessEnvironments", { accountKeys: row.keys });
    }
  };
  return (
    <SettingsScreen title={gt`Harnesses`} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {online.length === 0 ? (
          <Text className="text-foreground-muted">
            {scopeConfigPending ? (
              <T>Loading…</T>
            ) : projectSelected ? (
              gt`Select a project with a checkout on a connected environment.`
            ) : (
              <T>Select a connected environment.</T>
            )}
          </Text>
        ) : (
          <>
            {projectSelected ? null : (
              <UpdateAllHarnesses
                // A failure belongs to the environments it ran on.
                key={environments.map(({ environmentId }) => environmentId).join()}
                environments={online}
              />
            )}
            <EnvironmentMatrix
              rows={rows}
              environments={online}
              renderIcon={(row) => <HarnessAccountIcon row={row} />}
              aside={(row) => harnessRowVersion(row, m)}
              note={(row) => harnessRowNote(row, m)}
              onOpen={open}
              {...(readOnly === undefined ? {} : { footer: m(readOnly) })}
            >
              {rows.length > 0 ? null : (
                <Text textRole="body" className="px-4 py-3 text-foreground-muted">
                  {online.some(({ config }) => config === null)
                    ? gt`Loading…`
                    : gt`No harnesses configured.`}
                </Text>
              )}
              {canAdd ? (
                <SettingsActionRow
                  icon="plus"
                  label={gt({ context: "verb, adds a harness" })`Add harness`}
                  onPress={() => setAdding(true)}
                />
              ) : null}
            </EnvironmentMatrix>
          </>
        )}
        <TextGeneratorsSection
          environments={environments}
          online={online}
          hidden={online.length === 0 || projectSelected}
        />
        <UsageSourcesSection
          environments={environments}
          online={online}
          hidden={online.length === 0 || projectSelected}
        />
        {projectSelected ? null : <HarnessesAdvancedSection online={online} />}
      </ScreenScrollView>
      {adding ? (
        <AddHarnessSheet
          environments={environments}
          // The sheet has left by now, so the new account's page can open.
          onClose={(added, environmentIds) => {
            setAdding(false);
            const [environmentId, ...others] = environmentIds;
            if (added === null || environmentId === undefined || !navigation.isFocused()) return;
            const { instanceId } = added;
            if (others.length === 0) {
              pushSettingsPage(navigation, "SettingsHarness", { environmentId, instanceId });
            } else {
              pushSettingsPage(navigation, "SettingsHarnessEnvironments", {
                accountKeys: environmentIds.map((id) => harnessCellKey(id, instanceId)),
              });
            }
          }}
        />
      ) : null}
    </SettingsScreen>
  );
}

/** An account's harness logo, with a dot in its accent color. */
function HarnessAccountIcon({ row }: { readonly row: HarnessAccountRow }) {
  return (
    <View>
      <HarnessIcon harness={row.driver} iconUrl={row.iconUrl} size={22} />
      {row.accentColor === undefined ? null : (
        <View
          className="absolute -right-1 -bottom-1 size-2.5 rounded-full"
          style={{ backgroundColor: row.accentColor }}
        />
      )}
    </View>
  );
}
