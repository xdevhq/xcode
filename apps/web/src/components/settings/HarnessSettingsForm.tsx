import { useState } from "react";
import { isSecretReference, type EnvironmentId } from "@xcode/contracts";
import { T, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { Button, InlineButton } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { SecretInput } from "./SecretInput";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { SettingsRow } from "./settingsLayout";
import { type ArgumentRow, commandArgumentsEqual } from "@xcode/client-runtime/argument-rows";
import {
  configuredCommandArgs,
  deriveHarnessSettingsFields,
  nextHarnessConfigWithFieldValue,
  type HarnessSettingsFieldModel,
  readHarnessConfigBoolean,
  readHarnessConfigString,
  readSelectValue,
  reconcileRowsDraft,
  seedRowsDraft,
  type SettingsFormDefinition,
  toCommandArgumentRows,
} from "@xcode/client-runtime/harness-settings-form";
import { ArgumentRows } from "./ArgumentRows";

function HarnessCommandArguments({
  value,
  onChange,
  managedReason,
}: Pick<HarnessSettingsFormProps, "value" | "onChange"> & {
  readonly managedReason: string | undefined;
}) {
  const args = configuredCommandArgs(value);
  const [storedDraft, setDraft] = useState(() => seedRowsDraft(args, toCommandArgumentRows));
  const draft = reconcileRowsDraft(storedDraft, args, commandArgumentsEqual, (incoming) =>
    toCommandArgumentRows(incoming, storedDraft.rows),
  );
  if (draft !== storedDraft) setDraft(draft);
  const rows = draft.rows;

  const updateArguments = (nextRows: ReadonlyArray<ArgumentRow>) => {
    const next = nextRows.map((row) => row.value);
    setDraft({ rows: nextRows, seen: draft.seen, lastPublished: next });
    const config =
      value !== null && typeof value === "object" ? { ...(value as Record<string, unknown>) } : {};
    onChange({ ...config, commandArgs: next });
  };

  return (
    <ArgumentRows
      rows={rows}
      onChange={updateArguments}
      commitOnBlur
      readOnly={managedReason !== undefined}
    >
      {({ title, description, addButton, list }) => (
        <SettingsRow
          title={title}
          description={description}
          managed={managedReason}
          control={addButton}
        >
          {list === null ? null : <div className="mt-3 pb-2">{list}</div>}
        </SettingsRow>
      )}
    </ArgumentRows>
  );
}

interface HarnessSettingsFormProps {
  readonly definition: SettingsFormDefinition;
  readonly value: unknown;
  readonly idPrefix: string;
  readonly onChange: (nextConfig: Record<string, unknown> | undefined) => void;
  /** Config keys an administrator's policy pins, shown inert with the reason. */
  readonly managed?: { readonly keys: ReadonlySet<string>; readonly reason: string } | undefined;
  /** Where the secret providers offered for `SettingsSecretValue` fields are configured. */
  readonly environmentId?: EnvironmentId | undefined;
}

function SecretSettingsControl({
  field,
  value,
  inputId,
  descriptionId,
  environmentId,
  onChange,
}: {
  readonly field: HarnessSettingsFieldModel;
  readonly value: unknown;
  readonly inputId: string;
  readonly descriptionId: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly onChange: HarnessSettingsFormProps["onChange"];
}) {
  const gt = useGT();
  const sources = useSecretSources(environmentId);
  const saved =
    value !== null && typeof value === "object"
      ? (value as Record<string, unknown>)[field.key]
      : undefined;
  const reference = isSecretReference(saved) ? saved : undefined;
  const configured = reference !== undefined || (typeof saved === "string" && saved.length > 0);
  return (
    <div className="flex w-full min-w-0 items-start gap-2 @min-[32rem]/settings-row:w-80">
      <SecretSourceInput
        id={inputId}
        aria-describedby={descriptionId}
        aria-label={field.label}
        size="sm"
        className="min-w-0 flex-1"
        value={reference ?? ""}
        configured={reference === undefined && configured}
        sources={sources}
        environmentId={environmentId}
        onCommit={(next) => onChange(nextHarnessConfigWithFieldValue(value, field, next))}
        onSecretChange={(secret) =>
          onChange(nextHarnessConfigWithFieldValue(value, field, secret ?? ""))
        }
      />
      {configured ? (
        <Button
          type="button"
          size="icon-sm"
          variant="ghost-destructive"
          onClick={() => onChange(nextHarnessConfigWithFieldValue(value, field, ""))}
          aria-label={gt`Clear ${{ field: field.label }}`}
        >
          <XIcon className="size-3.5" />
        </Button>
      ) : null}
    </div>
  );
}

function HarnessSettingsSelect({
  field,
  value,
  inputId,
  size,
  className,
  onChange,
}: {
  readonly field: HarnessSettingsFieldModel;
  readonly value: unknown;
  readonly inputId: string;
  readonly size: "sm" | "xs";
  readonly className?: string | undefined;
  readonly onChange: HarnessSettingsFormProps["onChange"];
}) {
  const options = field.options ?? [];
  const fallback = options[0]?.value ?? "";
  const current = readSelectValue(value, field.key, options);
  const label = options.find((option) => option.value === current)?.label ?? current;
  return (
    <Select
      value={current}
      onValueChange={(next) => {
        if (typeof next !== "string") return;
        onChange(nextHarnessConfigWithFieldValue(value, field, next === fallback ? "" : next));
      }}
    >
      <SelectTrigger id={inputId} size={size} className={className} aria-label={field.label}>
        <SelectValue>{label}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="start" alignItemWithTrigger={false}>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function HarnessSettingsTextInput({
  field,
  value,
  inputId,
  descriptionId,
  onChange,
}: {
  readonly field: HarnessSettingsFieldModel;
  readonly value: unknown;
  readonly inputId: string;
  readonly descriptionId: string | undefined;
  readonly onChange: HarnessSettingsFormProps["onChange"];
}) {
  const persisted = readHarnessConfigString(value, field.key);
  const [rejectedState, setRejectedState] = useState<{
    readonly persisted: string;
    readonly value: string;
  } | null>(null);
  const rejected =
    rejectedState !== null && rejectedState.persisted === persisted ? rejectedState.value : null;
  if (rejectedState !== null && rejected === null) {
    setRejectedState(null);
  }
  return (
    <div className="flex w-full min-w-0 flex-col gap-1 @min-[32rem]/settings-row:w-56">
      <DraftInput
        dir="ltr"
        id={inputId}
        aria-describedby={descriptionId}
        size="sm"
        className="w-full max-w-full"
        type={field.control === "password" ? "password" : undefined}
        autoComplete={field.control === "password" ? "off" : undefined}
        value={rejected ?? persisted}
        placeholder={field.placeholder}
        onCommit={(next) => {
          const clears = field.clearWhenEmpty === "omit" && next.trim().length === 0;
          if (!clears && field.accepts?.(next) === false) {
            setRejectedState({ persisted, value: next });
            return;
          }
          setRejectedState(null);
          onChange(nextHarnessConfigWithFieldValue(value, field, next));
        }}
        aria-invalid={rejected !== null || undefined}
        spellCheck={false}
      />
      {rejected !== null ? (
        <p role="alert" className="text-2xs text-destructive">
          <T>Enter a valid value. It was not saved.</T>
        </p>
      ) : null}
    </div>
  );
}

interface HarnessSettingsFieldRowProps {
  readonly field: HarnessSettingsFieldModel;
  readonly value: unknown;
  readonly idPrefix: string;
  readonly onChange: HarnessSettingsFormProps["onChange"];
  readonly managedReason?: string | undefined;
  readonly environmentId: EnvironmentId | undefined;
}

function HarnessSettingsFieldRow({
  field,
  value,
  idPrefix,
  onChange,
  managedReason,
  environmentId,
}: HarnessSettingsFieldRowProps) {
  const gt = useGT();
  const inputId = `${idPrefix}-${field.key}`;
  const descriptionContent =
    field.description || field.descriptionLink ? (
      <>
        {field.description}
        {field.descriptionLink ? (
          <>
            {" "}
            <InlineButton
              render={
                <a href={field.descriptionLink.href} target="_blank" rel="noreferrer noopener" />
              }
            >
              {field.descriptionLink.label}
            </InlineButton>
          </>
        ) : null}
      </>
    ) : null;

  const descriptionId = descriptionContent ? `${inputId}-description` : undefined;
  const secretConfigured =
    field.secret === true && readHarnessConfigString(value, field.key).length > 0;
  const control =
    field.control === "switch" ? (
      <Switch
        checked={readHarnessConfigBoolean(value, field.key, field.defaultBooleanValue)}
        onCheckedChange={(checked) =>
          onChange(nextHarnessConfigWithFieldValue(value, field, Boolean(checked)))
        }
        aria-label={field.label}
        aria-describedby={descriptionId}
      />
    ) : field.control === "select" ? (
      <HarnessSettingsSelect
        field={field}
        value={value}
        inputId={inputId}
        size="sm"
        className="w-full max-w-full @min-[32rem]/settings-row:w-56"
        onChange={onChange}
      />
    ) : field.control === "textarea" ? (
      <Textarea
        dir="ltr"
        id={inputId}
        aria-describedby={descriptionId}
        className="w-full max-w-full @min-[32rem]/settings-row:w-[min(24rem,50cqw)]"
        value={readHarnessConfigString(value, field.key)}
        onChange={(event) =>
          onChange(nextHarnessConfigWithFieldValue(value, field, event.target.value))
        }
        placeholder={field.placeholder}
        spellCheck={false}
      />
    ) : field.acceptsSecretReference && environmentId !== undefined ? (
      <SecretSettingsControl
        field={field}
        value={value}
        inputId={inputId}
        descriptionId={descriptionId}
        environmentId={environmentId}
        onChange={onChange}
      />
    ) : field.secret ? (
      <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-56">
        <SecretInput
          id={inputId}
          aria-describedby={descriptionId}
          size="sm"
          className="min-w-0 flex-1"
          configured={secretConfigured}
          value=""
          onCommit={(next) => onChange(nextHarnessConfigWithFieldValue(value, field, next))}
        />
        {secretConfigured ? (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost-destructive"
            onClick={() => onChange(nextHarnessConfigWithFieldValue(value, field, ""))}
            aria-label={gt`Clear ${{ field: field.label }}`}
          >
            <XIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>
    ) : (
      <HarnessSettingsTextInput
        field={field}
        value={value}
        inputId={inputId}
        descriptionId={descriptionId}
        onChange={onChange}
      />
    );

  return (
    <SettingsRow
      title={
        field.control === "switch" ? field.label : <label htmlFor={inputId}>{field.label}</label>
      }
      description={
        descriptionContent ? <span id={descriptionId}>{descriptionContent}</span> : undefined
      }
      control={control}
      managed={managedReason}
    />
  );
}

export function HarnessSettingsForm({
  definition,
  value,
  idPrefix,
  onChange,
  managed,
  environmentId,
}: HarnessSettingsFormProps) {
  const resolve = useMessages();
  const fields = deriveHarnessSettingsFields(definition, value ?? {}, resolve);
  const isLocalAcp =
    definition.driverKind === "acpRegistry" && readHarnessConfigString(value, "source") === "local";

  if (fields.length === 0) {
    return null;
  }

  return (
    <>
      {fields.map((field) => (
        <HarnessSettingsFieldRow
          key={field.key}
          field={field}
          value={value}
          idPrefix={idPrefix}
          onChange={onChange}
          managedReason={managed?.keys.has(field.key) ? managed.reason : undefined}
          environmentId={environmentId}
        />
      ))}
      {isLocalAcp ? (
        <HarnessCommandArguments
          value={value}
          onChange={onChange}
          managedReason={managed?.keys.has("commandArgs") ? managed.reason : undefined}
        />
      ) : null}
    </>
  );
}
