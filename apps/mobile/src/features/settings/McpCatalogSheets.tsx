import {
  agentServerImportNote,
  mcpOverrideFormFor,
  mcpServerFormFor,
  type McpOverrideForm,
  type McpServerTarget,
} from "@xcode/client-runtime/mcp-catalog-editor";
import type {
  McpCatalogRow,
  McpOverrideFields,
  McpServerForm,
} from "@xcode/client-runtime/mcp-catalog-forms";
import type { HarnessInstanceId, McpCatalogTestConnectionResult } from "@xcode/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Keyboard } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Notice } from "../../components/ui/Notice";
import { Sheet } from "../../components/ui/Sheet";
import { type SheetFormHandle, SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { type ConnectionContext, useConnectionForm } from "./useMcpConnectionForm";

interface HarnessOption {
  readonly id: HarnessInstanceId;
  readonly label: string;
  readonly enabled: boolean;
}

interface SheetContext extends ConnectionContext {
  readonly harnesses: ReadonlyArray<HarnessOption>;
  /** Why the last save failed. */
  readonly problem: string | undefined;
  /** Why it can't be saved over what is there now. */
  readonly conflict: string | null;
  readonly onReload: () => void;
  readonly onClose: () => void;
}

/** Saves, then lets the sheet leave before its caller unmounts it. */
function useSheetSave(context: SheetContext, save: () => Promise<boolean>) {
  const gt = useGT();
  const scroll = useRef<SheetFormHandle | null>(null);
  const [saved, setSaved] = useState(false);
  return {
    scroll,
    sheet: {
      fullHeight: true,
      open: !saved,
      dismissDisabled: context.saving && !saved,
      onClose: context.onClose,
      confirm: {
        label: gt`Save`,
        disabled: context.conflict !== null,
        loading: context.saving,
        onPress: () => {
          Keyboard.dismiss();
          void save().then((ok) => {
            if (ok) setSaved(true);
            else scroll.current?.scrollToSection(0);
          });
        },
      },
    },
  };
}

function SheetProblems({ context }: { readonly context: SheetContext }) {
  const gt = useGT();
  const m = useMessages();
  const { conflict, problem } = context;
  return (
    <>
      {conflict === null ? null : (
        <>
          <Notice tone="warning" message={m(conflict)} />
          <ListSection>
            <ListActionRow
              icon="arrow.clockwise"
              label={gt`Reload current version`}
              onPress={context.onReload}
            />
          </ListSection>
        </>
      )}
      {problem === undefined ? null : <Notice tone="danger" message={problem} />}
    </>
  );
}

/** Adds, imports or edits a server that belongs to the environment, project or thread shown. */
export function McpCatalogServerSheet(
  props: SheetContext & {
    readonly target: McpServerTarget;
    /** The agent's own copy that this one can stand in for. */
    readonly replaceable: string | null;
    readonly onSave: (form: McpServerForm, replaced: string | null) => Promise<boolean>;
    readonly test: {
      readonly busy: boolean;
      readonly problem: string | undefined;
      readonly run: (form: McpServerForm) => Promise<McpCatalogTestConnectionResult | null>;
    } | null;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const { target, replaceable, test, saving } = props;
  const imported = target.kind === "create" ? target.imported : undefined;
  const [initial] = useState(() => mcpServerFormFor(target, props.config));
  const [form, setForm] = useState(initial);
  const [replaceOwn, setReplaceOwn] = useState(true);
  const [tested, setTested] = useState<{
    readonly form: McpServerForm;
    readonly result: McpCatalogTestConnectionResult | null;
  } | null>(null);
  const update = (patch: Partial<McpServerForm>) =>
    setForm((current) => ({ ...current, ...patch }));
  const harnesses = useHarnessPicker({
    harnesses: props.harnesses,
    selection: { all: form.allHarnesses, ids: form.harnessInstanceIds },
    disabled: saving,
    onChange: ({ all, ids }) => update({ allHarnesses: all, harnessInstanceIds: ids }),
  });
  const connection = useConnectionForm(props, form, setForm);
  const { scroll, sheet } = useSheetSave(props, () =>
    props.onSave(form, replaceOwn ? replaceable : null),
  );
  // A result describes the exact form it tested; any edit hides it.
  const current = tested !== null && tested.form === form ? tested : null;
  return (
    <Sheet
      title={
        imported !== undefined
          ? gt`Import ${{ server: imported.name }}`
          : target.kind === "create"
            ? gt`Add an MCP server`
            : gt`Edit ${{ server: initial.name }}`
      }
      {...sheet}
      pages={[...harnesses.pages, ...connection.pages]}
    >
      <SheetFormScrollView ref={scroll}>
        <SheetProblems context={props} />
        <ListSection
          separated
          {...(imported === undefined ? {} : { footer: agentServerImportNote(imported, m) })}
        >
          <ListInputRow
            label={gt`Name`}
            value={form.name}
            disabled={saving}
            onChangeText={(name) => update({ name })}
          />
          <ListToggleRow
            label={gt({ context: "a server that is turned on" })`On`}
            value={form.enabled}
            disabled={saving}
            onValueChange={(enabled) => update({ enabled })}
          />
          {harnesses.row}
        </ListSection>
        {connection.sections}
        {replaceable === null ? null : (
          <ListSection
            footer={gt`Agents here stop loading ${{ server: replaceable }} from their own configs, so its tools don't appear twice. Turn it back on under Your agents' own servers.`}
          >
            <ListToggleRow
              label={gt`Use only this copy in X Code`}
              value={replaceOwn}
              disabled={saving}
              onValueChange={setReplaceOwn}
            />
          </ListSection>
        )}
        {test === null ? null : (
          <ListSection
            separated
            problem={current === null ? undefined : test.problem}
            footer={gt`Connects with this form as it is, before you save.`}
          >
            <ListActionRow
              icon="bolt.horizontal.circle"
              label={gt`Test connection`}
              loading={test.busy}
              onPress={() => {
                Keyboard.dismiss();
                setTested({ form, result: null });
                void test
                  .run(form)
                  .then((result) =>
                    setTested((latest) => (latest?.form === form ? { form, result } : latest)),
                  );
              }}
            />
            {current?.result ? <TestResult result={current.result} /> : null}
          </ListSection>
        )}
      </SheetFormScrollView>
    </Sheet>
  );
}

const SHOWN_TOOLS = 20;

function TestResult({ result }: { readonly result: McpCatalogTestConnectionResult }) {
  const gt = useGT();
  const { serverInfo, tools } = result;
  const shown = tools.slice(0, SHOWN_TOOLS);
  const more = tools.length - shown.length + (result.omittedToolCount ?? 0);
  return (
    <>
      <ListRowLayout
        icon="checkmark.circle"
        label={
          serverInfo === undefined
            ? gt`Connected`
            : gt`Connected to ${{ server: `${serverInfo.title ?? serverInfo.name} ${serverInfo.version}` }}`
        }
        {...(tools.length === 0 ? { description: gt`It has no tools.` } : {})}
      />
      {shown.map((tool) => (
        <ListRowLayout
          key={tool.name}
          label={tool.name}
          {...(tool.description ? { description: tool.description } : {})}
          oneLine
        />
      ))}
      {more > 0 || result.truncated ? (
        <ListRowLayout
          label={result.truncated ? gt`And more tools` : gt`And ${{ count: more }} more`}
        />
      ) : null}
    </>
  );
}

/** Changes an inherited server for one project or thread; what is left alone keeps following it. */
export function McpCatalogOverrideSheet(
  props: SheetContext & {
    readonly row: McpCatalogRow;
    readonly scope: "project" | "thread";
    readonly onSave: (form: McpOverrideForm) => Promise<boolean>;
  },
) {
  const gt = useGT();
  const { row, saving } = props;
  const { definition } = row;
  const [form, setForm] = useState(() => mcpOverrideFormFor(row));
  const { fields } = form;
  const update = (patch: Partial<McpOverrideFields>) =>
    setForm((current) => ({ ...current, fields: { ...current.fields, ...patch } }));
  const follows = fields.harnessInstanceIds === null && fields.allHarnesses === null;
  const harnesses = useHarnessPicker({
    harnesses: props.harnesses,
    selection: follows
      ? { all: definition.allHarnesses === true, ids: definition.harnessInstanceIds }
      : { all: fields.allHarnesses === true, ids: fields.harnessInstanceIds ?? [] },
    disabled: saving,
    follow: {
      active: follows,
      onPress: () => update({ harnessInstanceIds: null, allHarnesses: null }),
    },
    onChange: ({ all, ids }) => update({ allHarnesses: all, harnessInstanceIds: ids }),
  });
  const connection = useConnectionForm(props, form.server, (server) =>
    setForm((current) => ({ ...current, server })),
  );
  const { scroll, sheet } = useSheetSave(props, () => props.onSave(form));
  const on = gt({ context: "a server that is turned on" })`On`;
  const off = gt({ context: "a server that is turned off" })`Off`;
  return (
    <Sheet
      title={definition.name}
      {...sheet}
      pages={[...harnesses.pages, ...(form.replaceTransport ? connection.pages : [])]}
    >
      <SheetFormScrollView ref={scroll}>
        <SheetProblems context={props} />
        <ListSection
          separated
          footer={
            props.scope === "thread"
              ? gt`What you change applies to this thread only. The rest keeps following the server's own settings.`
              : gt`What you change applies to this project only. The rest keeps following the server's own settings.`
          }
        >
          <ListInputRow
            label={gt`Name`}
            value={fields.name}
            placeholder={definition.name}
            disabled={saving}
            onChangeText={(name) => update({ name })}
          />
          {harnesses.row}
        </ListSection>
        <ListSection title={gt({ context: "whether a server is on or off" })`State`} separated>
          <ListChoiceRow
            label={gt`Same as everywhere else`}
            description={definition.enabled ? on : off}
            selected={fields.enabled === null}
            disabled={saving}
            onPress={() => update({ enabled: null })}
          />
          <ListChoiceRow
            label={on}
            selected={fields.enabled === true}
            disabled={saving}
            onPress={() => update({ enabled: true })}
          />
          <ListChoiceRow
            label={off}
            selected={fields.enabled === false}
            disabled={saving}
            onPress={() => update({ enabled: false })}
          />
        </ListSection>
        <ListSection
          {...(form.replaceTransport && row.override?.transport === undefined
            ? { footer: gt`Stored secrets don't carry over, so enter each one again.` }
            : {})}
        >
          <ListToggleRow
            label={gt`Use a different connection here`}
            value={form.replaceTransport}
            disabled={saving}
            onValueChange={(replaceTransport) =>
              setForm((current) => ({ ...current, replaceTransport }))
            }
          />
        </ListSection>
        {form.replaceTransport ? connection.sections : null}
      </SheetFormScrollView>
    </Sheet>
  );
}

interface HarnessSelection {
  /** Every harness, including ones added later. */
  readonly all: boolean;
  readonly ids: ReadonlyArray<HarnessInstanceId>;
}

interface HarnessPickerProps {
  readonly harnesses: ReadonlyArray<HarnessOption>;
  readonly selection: HarnessSelection;
  readonly disabled: boolean;
  /** For an override: goes back to the server's own harnesses. */
  readonly follow?: { readonly active: boolean; readonly onPress: () => void };
  readonly onChange: (selection: HarnessSelection) => void;
}

/** A row that says which harnesses get a server, and the page it opens to choose them. */
function useHarnessPicker(props: HarnessPickerProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { all, ids } = props.selection;
  return {
    row: (
      <ListRow
        label={gt`Harnesses`}
        detail={
          all
            ? gt({ context: "every harness" })`All`
            : ids.length === 0
              ? gt({ context: "no harness" })`None`
              : ids.length > 2
                ? gt`${{ count: ids.length }} selected`
                : ids
                    .map((id) => props.harnesses.find((harness) => harness.id === id)?.label ?? id)
                    .join(", ")
        }
        onPress={() => setOpen(true)}
      />
    ),
    pages: open
      ? [
          {
            key: "harnesses",
            title: gt`Harnesses`,
            onBack: () => setOpen(false),
            children: <HarnessPage {...props} />,
          },
        ]
      : [],
  };
}

function HarnessPage({ harnesses, selection, disabled, follow, onChange }: HarnessPickerProps) {
  const gt = useGT();
  const { all, ids } = selection;
  const [before, setBefore] = useState<ReadonlyArray<HarnessInstanceId> | null>(null);
  const known = new Set(harnesses.map(({ id }) => id));
  const shown = [
    ...harnesses,
    ...ids.filter((id) => !known.has(id)).map((id) => ({ id, label: id, enabled: false })),
  ];
  return (
    <SheetFormScrollView>
      {follow === undefined ? null : (
        <ListSection>
          <ListChoiceRow
            label={gt`Same as everywhere else`}
            selected={follow.active}
            disabled={disabled}
            onPress={follow.onPress}
          />
        </ListSection>
      )}
      <ListSection
        separated
        problem={
          !all && ids.length === 0 ? gt`Not assigned to a harness, so no agent gets it.` : undefined
        }
      >
        <ListChoiceRow
          multiple
          label={gt`All harnesses`}
          description={gt`Includes harnesses added later`}
          selected={all}
          disabled={disabled}
          onPress={() => {
            if (all) {
              onChange({ all: false, ids: before ?? ids });
              return;
            }
            setBefore(ids);
            // Every current one is saved too, for a server that predates "all".
            onChange({ all: true, ids: harnesses.map(({ id }) => id) });
          }}
        />
        {shown.map((harness) => {
          const selected = all || ids.includes(harness.id);
          return (
            <ListChoiceRow
              key={harness.id}
              multiple
              label={harness.label}
              {...(harness.enabled
                ? {}
                : {
                    description: known.has(harness.id)
                      ? gt`Turned off on this environment`
                      : gt`Not on this environment`,
                  })}
              selected={selected}
              disabled={disabled || all}
              onPress={() =>
                onChange({
                  all,
                  ids: selected ? ids.filter((id) => id !== harness.id) : [...ids, harness.id],
                })
              }
            />
          );
        })}
      </ListSection>
    </SheetFormScrollView>
  );
}
