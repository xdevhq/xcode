import { settleFormSave, startFormSave } from "@xcode/client-runtime/environment-form";
import type { HarnessesEnvironment } from "@xcode/client-runtime/harnesses-matrix";
import {
  buildUsageSourceRows,
  hasUsageSourceInput,
  sameSentUsageSource,
  toggleUsageSourceEnvironment,
  type UsageSourceForm,
  usageSourceForm,
  usageSourceKindLabel,
  usageSourceLock,
  usageSourceView,
  saveUsageSource,
  type UsageSourceRow,
  usageSourceRowNote,
} from "@xcode/client-runtime/usage-sources";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Keyboard, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { type SheetFormHandle, SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { EnvironmentMatrix } from "./components/EnvironmentMatrix";
import { FormEnvironments } from "./FormEnvironments";
import { SecretValueSections } from "./HarnessSecretSheets";
import { pushSettingsPage } from "./settings-navigation";
import { updateUsageSources } from "./usageSources";

/** Where quotas are read from besides the harnesses themselves, each once for all environments. */
export function UsageSourcesSection(props: {
  readonly environments: ReadonlyArray<HarnessesEnvironment>;
  readonly online: ReadonlyArray<HarnessesEnvironment>;
  /** Hides the list. An open sheet stays, with what was typed in it. */
  readonly hidden: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environments, online } = props;
  const rows = buildUsageSourceRows(environments);
  const [adding, setAdding] = useState(false);
  return (
    <>
      {props.hidden ? null : (
        <EnvironmentMatrix
          title={gt`Usage sources`}
          rows={rows}
          environments={online}
          renderIcon={() => (
            <View className="size-[22px] items-center justify-center">
              <SymbolView
                name="chart.bar.xaxis"
                size={18}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </View>
          )}
          note={(row) => usageSourceRowNote(row, m)}
          onOpen={({ key }) =>
            pushSettingsPage(navigation, "SettingsUsageSource", { sourceKey: key })
          }
        >
          {rows.length > 0 ? null : (
            <Text textRole="body" className="px-4 py-3 text-foreground-muted">
              {online.some(({ config }) => config === null)
                ? gt`Loading…`
                : gt`No usage sources yet`}
            </Text>
          )}
          {online.some((environment) => usageSourceLock(environment) === null) ? (
            <ListActionRow
              icon="plus"
              label={gt`Add usage source`}
              onPress={() => setAdding(true)}
            />
          ) : null}
        </EnvironmentMatrix>
      )}
      {adding ? (
        <UsageSourceSheet
          environments={environments}
          editing={null}
          onClose={() => setAdding(false)}
        />
      ) : null}
    </>
  );
}

/** Adds a hub, an endpoint or a command to one or several environments, or edits it wherever it is. */
export function UsageSourceSheet(props: {
  readonly environments: ReadonlyArray<HarnessesEnvironment>;
  readonly editing: UsageSourceRow | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environments, editing } = props;
  const [form, setForm] = useState(() => usageSourceForm(environments, editing));
  const [closed, setClosed] = useState(false);
  const scroll = useRef<SheetFormHandle | null>(null);
  const { targets, secretSources, problems, storedKey, keyNote, source } = usageSourceView(
    form,
    environments,
    m,
  );
  const { fixed } = targets;
  const saving = form.choice.saving.size > 0;
  // A save whose reply was lost completes when its environment reconnects and reports the source.
  const done = closed || (targets.complete && targets.landed);
  const change = (patch: Partial<UsageSourceForm>) =>
    setForm((current) => ({ ...current, ...patch }));
  const { kind } = form;
  const commandSource = kind === "command";
  const keyLabel =
    kind === "cliproxy"
      ? gt`Management key`
      : commandSource
        ? gt`Token (optional)`
        : gt`Bearer token (optional)`;
  const save = async () => {
    Keyboard.dismiss();
    if (saving) return;
    if (targets.complete) {
      setClosed(true);
      return;
    }
    if (source === null || targets.chosen.length === 0) {
      change({ attempted: true });
      scroll.current?.scrollToSection(0);
      return;
    }
    setForm((current) => ({
      ...current,
      attempted: true,
      choice: startFormSave(current.choice, targets.chosen),
    }));
    const { sent, outcome } = await saveUsageSource(
      targets.chosen,
      form,
      source,
      (environmentId) =>
        appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))?.usageLimitSources,
      updateUsageSources,
    );
    setForm((current) => ({
      ...current,
      choice: settleFormSave(current.choice, sent, targets.reached, outcome, sameSentUsageSource),
    }));
    if (outcome.failed.length === 0 && targets.waiting.length === 0) setClosed(true);
    else scroll.current?.scrollToSection(0);
  };
  return (
    <Sheet
      title={editing === null ? gt`Add usage source` : gt`Edit usage source`}
      fullHeight
      open={!done}
      dismissDisabled={saving}
      onCloseRequest={
        hasUsageSourceInput(form) && !targets.complete
          ? () =>
              Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
                { text: gt`Keep editing`, style: "cancel" },
                {
                  text: gt`Discard changes`,
                  style: "destructive",
                  onPress: () => setClosed(true),
                },
              ])
          : undefined
      }
      confirm={{
        label: editing === null ? gt`Add` : gt`Save`,
        loading: saving,
        disabled: targets.chosen.length === 0 && targets.waiting.length > 0,
        onPress: () => void save(),
      }}
      onClose={props.onClose}
    >
      <SheetFormScrollView ref={scroll}>
        {targets.listed.length > 1 ||
        targets.failure !== null ||
        targets.listed.some(({ blocked }) => blocked !== null) ? (
          <FormEnvironments
            targets={targets}
            attempted={form.attempted}
            saving={saving}
            note={({ blocked }) => blocked}
            onToggle={(environmentId) =>
              setForm((current) => toggleUsageSourceEnvironment(current, environmentId))
            }
          />
        ) : null}
        {editing === null ? (
          <ListSection
            title={gt`Type`}
            separated
            footer={
              kind === "cliproxy"
                ? gt`Shows every account the hub pools.`
                : commandSource
                  ? gt`Runs a program on the environment that prints usage as JSON. It runs without a shell and has 10 seconds to finish.`
                  : gt`Reads an endpoint the environment can reach.`
            }
          >
            {(["cliproxy", "http", "command"] as const).map((kind) => (
              <ListChoiceRow
                key={kind}
                label={usageSourceKindLabel(kind, m)}
                selected={form.kind === kind}
                disabled={fixed}
                onPress={() => change({ kind })}
              />
            ))}
          </ListSection>
        ) : null}
        <ListSection separated problem={form.attempted ? problems.get("address") : undefined}>
          {commandSource ? (
            <>
              <ListInputRow
                label={gt`Program`}
                keyboard="verbatim"
                placeholder="/usr/local/bin/openrouter-usage"
                value={form.command}
                disabled={fixed}
                onChangeText={(command) => change({ command })}
              />
              <ListInputRow
                label={gt`Arguments`}
                accessibilityLabel={gt`Arguments, one per line (optional)`}
                keyboard="verbatim"
                placeholder={gt`One per line`}
                multiline
                value={form.args}
                disabled={fixed}
                onChangeText={(args) => change({ args })}
              />
            </>
          ) : (
            <ListInputRow
              label={gt`URL`}
              accessibilityLabel={kind === "http" ? gt`Endpoint URL` : gt`Hub URL`}
              keyboard="url"
              placeholder="https://hub.example.ts.net:8318"
              value={form.url}
              disabled={fixed}
              onChangeText={(url) => change({ url })}
            />
          )}
          <ListInputRow
            label={gt`Name`}
            accessibilityLabel={gt`Name (optional)`}
            placeholder={gt({ context: "a field that can be left empty" })`Optional`}
            value={form.label}
            disabled={fixed}
            onChangeText={(label) => change({ label })}
          />
        </ListSection>
        <SecretValueSections
          title={keyLabel}
          setting={{
            label: keyLabel,
            description:
              keyNote ??
              (commandSource
                ? gt`Stored on the environment and never returned to the app. The program reads it from XCODE_USAGE_SOURCE_TOKEN.`
                : gt`Stored on the environment and never returned to the app.`),
            placeholder: undefined,
            secret: true,
            stored: storedKey,
          }}
          draft={form.key}
          sources={secretSources}
          problem={form.attempted ? problems.get("key") : undefined}
          saving={fixed}
          onChange={(key) => change({ key })}
        />
      </SheetFormScrollView>
    </Sheet>
  );
}
