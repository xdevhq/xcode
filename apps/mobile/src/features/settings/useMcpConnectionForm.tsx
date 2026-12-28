import {
  mcpCredentialText,
  newRegisteredClient,
  withMcpCredentialSource,
  withMcpCredentialText,
  type McpCredentialField,
  type McpNamedCredential,
  type McpServerForm,
} from "@xcode/client-runtime/mcp-catalog-forms";
import { STARTUP_HINT, STARTUP_LABEL } from "@xcode/client-runtime/mcp-server-form";
import { settingSecretSources } from "@xcode/client-runtime/secret-request";
import { AuthHarnessesManageScope, type EnvironmentId, type ServerConfig } from "@xcode/contracts";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import type { SheetPage } from "../../components/ui/Sheet.types";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentScope } from "../../state/session";

export interface ConnectionContext {
  readonly environmentId: EnvironmentId;
  readonly config: ServerConfig | null;
  readonly saving: boolean;
}

type OpenCredential = { readonly list: "headers" | "env"; readonly rowId: string } | "client";

/** How a server is reached, signed in to and given its secrets, for servers and overrides alike. */
export function useConnectionForm(
  { environmentId, config, saving }: ConnectionContext,
  form: McpServerForm,
  onChange: (form: McpServerForm) => void,
): { readonly sections: ReactNode; readonly pages: ReadonlyArray<SheetPage> } {
  const gt = useGT();
  const m = useMessages();
  const [initial] = useState(form);
  const [open, setOpen] = useState<OpenCredential | null>(null);
  // The server reads a secret provider only for sessions that manage harnesses.
  const canReference = useEnvironmentScope(environmentId, AuthHarnessesManageScope);
  const update = (patch: Partial<McpServerForm>) => onChange({ ...form, ...patch });
  const { authorization } = form;
  const http = form.transport !== "stdio";
  const list = http ? "headers" : "env";
  const items = form[list];
  const client = authorization.type === "oauth-pre-registered" ? authorization : null;
  const referenceHint = gt`${{ reference: "${NAME}" }} reads a variable of the machine X Code runs on.`;

  const pageFor = (
    page: Pick<CredentialPageProps, "field" | "saved" | "label" | "name" | "removeLabel"> & {
      readonly title: string;
    },
    change: (field: McpCredentialField | null) => void,
  ): SheetPage => {
    const { source, text } = mcpCredentialText(page.field);
    const variables = config?.environment.capabilities.mcpCredentialSources === true;
    return {
      key: "credential",
      title: page.title,
      onBack: () => setOpen(null),
      children: (
        <CredentialPage
          {...page}
          variables={variables || source === "environment"}
          sources={settingSecretSources(
            variables && canReference ? config : null,
            source === null || source === "environment"
              ? undefined
              : { provider: source, reference: text },
            m,
          )}
          disabled={saving}
          onChange={change}
          onRemove={() => {
            setOpen(null);
            change(null);
          }}
        />
      ),
    };
  };
  const pages: Array<SheetPage> = [];
  const item =
    open === null || open === "client" || open.list !== list
      ? undefined
      : items.find(({ rowId }) => rowId === open.rowId);
  if (open === "client" && client?.clientSecret) {
    const saved =
      initial.authorization.type === "oauth-pre-registered"
        ? initial.authorization.clientSecret
        : null;
    pages.push(
      pageFor(
        {
          title: gt`Client secret`,
          label: gt`Client secret`,
          removeLabel: gt`Remove client secret`,
          field: client.clientSecret,
          saved,
        },
        (clientSecret) => update({ authorization: { ...client, clientSecret } }),
      ),
    );
  } else if (item !== undefined) {
    const put = (next: McpNamedCredential | null) =>
      update({
        [list]: items.flatMap((entry) =>
          entry.rowId !== item.rowId ? [entry] : next === null ? [] : [next],
        ),
      });
    pages.push(
      pageFor(
        {
          title: http ? gt`Header` : gt`Environment variable`,
          label: item.name,
          removeLabel: http ? gt`Remove header` : gt`Remove variable`,
          field: item.credential,
          saved: initial[list].find(({ rowId }) => rowId === item.rowId)?.credential ?? null,
          name: (
            <ListInputRow
              label={gt`Name`}
              accessibilityLabel={http ? gt`Header name` : gt`Variable name`}
              value={item.name}
              keyboard="verbatim"
              // oxlint-disable-next-line xcode/no-untranslated-copy -- example names, which stay English
              placeholder={http ? "X-Api-Key" : "API_TOKEN"}
              disabled={saving}
              onChangeText={(name) =>
                put({ ...item, name, credential: { ...item.credential, name } })
              }
            />
          ),
        },
        (credential) => put(credential === null ? null : { ...item, credential }),
      ),
    );
  }

  const describe = (field: McpCredentialField) => {
    const { source, text } = mcpCredentialText(field);
    if (source !== null) return text;
    return field.kind === "stored"
      ? gt({ context: "a secret the environment has" })`Saved`
      : text === ""
        ? gt({ context: "a secret that isn't filled in yet" })`Missing`
        : gt({ context: "a secret typed in and not saved yet" })`Entered`;
  };
  const sections = (
    <>
      <ListSection title={gt`Connection`} separated>
        <ListChoiceRow
          label={gt`Streamable HTTP`}
          selected={form.transport === "streamable-http"}
          disabled={saving}
          onPress={() => update({ transport: "streamable-http" })}
        />
        <ListChoiceRow
          label={gt`HTTP with SSE`}
          description={gt`For older servers`}
          selected={form.transport === "legacy-sse"}
          disabled={saving}
          onPress={() => update({ transport: "legacy-sse" })}
        />
        <ListChoiceRow
          label={gt`Local command`}
          selected={!http}
          disabled={saving}
          onPress={() => update({ transport: "stdio" })}
        />
      </ListSection>
      {http ? (
        <ListSection footer={referenceHint}>
          <ListInputRow
            label={gt`URL`}
            value={form.url}
            keyboard="url"
            placeholder="https://"
            disabled={saving}
            onChangeText={(url) => update({ url })}
          />
        </ListSection>
      ) : (
        <ListSection separated footer={referenceHint}>
          <ListInputRow
            label={gt`Command`}
            value={form.command}
            keyboard="verbatim"
            placeholder="npx"
            disabled={saving}
            onChangeText={(command) => update({ command })}
          />
          <ListInputRow
            label={gt`Arguments`}
            value={form.args}
            keyboard="verbatim"
            multiline
            placeholder={gt`One per line`}
            disabled={saving}
            onChangeText={(args) => update({ args })}
          />
          <ListInputRow
            label={gt`Folder`}
            accessibilityLabel={gt`Working directory`}
            value={form.cwd}
            keyboard="verbatim"
            placeholder={gt`The thread's folder`}
            disabled={saving}
            onChangeText={(cwd) => update({ cwd })}
          />
        </ListSection>
      )}
      {http ? (
        <ListSection
          title={gt`Sign-in`}
          separated
          {...(authorization.type === "detect"
            ? { footer: gt`X Code asks the server when you save.` }
            : client === null
              ? {}
              : {
                  footer: gt`Set the issuer only if it isn't the server itself, and the token endpoint only if it isn't on the issuer's address.`,
                })}
        >
          {initial.authorization.type === "detect" ? (
            <ListChoiceRow
              label={gt`Detect when saving`}
              selected={authorization.type === "detect"}
              disabled={saving}
              onPress={() => update({ authorization: { type: "detect" } })}
            />
          ) : null}
          <ListChoiceRow
            label={gt`None or headers`}
            selected={authorization.type === "none"}
            disabled={saving}
            onPress={() => update({ authorization: { type: "none" } })}
          />
          <ListChoiceRow
            // oxlint-disable-next-line xcode/no-untranslated-copy -- the protocol's name
            label="OAuth"
            selected={authorization.type === "oauth-automatic"}
            disabled={saving}
            onPress={() => update({ authorization: { type: "oauth-automatic" } })}
          />
          <ListChoiceRow
            label={gt`OAuth with a registered client`}
            selected={client !== null}
            disabled={saving}
            onPress={() => {
              if (client === null) update({ authorization: newRegisteredClient });
            }}
          />
          {client === null
            ? null
            : [
                <ListInputRow
                  key="client-id"
                  label={gt`Client ID`}
                  value={client.clientId}
                  keyboard="verbatim"
                  disabled={saving}
                  onChangeText={(clientId) => update({ authorization: { ...client, clientId } })}
                />,
                <ListRow
                  key="client-secret"
                  label={gt`Client secret`}
                  detail={
                    client.clientSecret === null
                      ? gt`Only if the client has one`
                      : describe(client.clientSecret)
                  }
                  disabled={saving}
                  onPress={() => {
                    if (client.clientSecret === null)
                      update({
                        authorization: {
                          ...client,
                          clientSecret: { kind: "new-secret", name: "client-secret", value: "" },
                        },
                      });
                    setOpen("client");
                  }}
                />,
                <ListInputRow
                  key="issuer"
                  label={gt`Issuer`}
                  value={client.issuer}
                  keyboard="url"
                  placeholder="https://"
                  disabled={saving}
                  onChangeText={(issuer) => update({ authorization: { ...client, issuer } })}
                />,
                <ListInputRow
                  key="token-endpoint"
                  label={gt`Token endpoint`}
                  value={client.tokenEndpoint}
                  keyboard="url"
                  placeholder="https://"
                  disabled={saving}
                  onChangeText={(tokenEndpoint) =>
                    update({ authorization: { ...client, tokenEndpoint } })
                  }
                />,
              ]}
        </ListSection>
      ) : (
        <ListSection footer={m(STARTUP_HINT)}>
          <ListToggleRow
            label={m(STARTUP_LABEL)}
            value={form.startWithSession}
            disabled={saving}
            onValueChange={(startWithSession) => update({ startWithSession })}
          />
        </ListSection>
      )}
      <ListSection
        title={http ? gt`Headers` : gt`Environment variables`}
        separated
        footer={gt`Values are sent privately when you test or save, and are never shown again.`}
      >
        {items.map((entry) => (
          <ListRow
            key={entry.rowId}
            label={entry.name.trim() || gt`Unnamed`}
            detail={describe(entry.credential)}
            disabled={saving}
            onPress={() => setOpen({ list, rowId: entry.rowId })}
          />
        ))}
        <ListActionRow
          icon="plus"
          label={http ? gt`Add header` : gt`Add variable`}
          disabled={saving}
          onPress={() => {
            const rowId = uuidv4();
            const credential = { kind: "new-secret", name: "", value: "" } as const;
            update({ [list]: [...items, { rowId, name: "", credential }] });
            setOpen({ list, rowId });
          }}
        />
      </ListSection>
    </>
  );
  return { sections, pages };
}

interface CredentialPageProps {
  readonly label: string;
  readonly name?: ReactNode;
  readonly removeLabel: string;
  readonly field: McpCredentialField;
  /** What the form opened with, which clearing a replacement goes back to. */
  readonly saved: McpCredentialField | null;
  readonly variables: boolean;
  readonly sources: ReturnType<typeof settingSecretSources>;
  readonly disabled: boolean;
  readonly onChange: (field: McpCredentialField) => void;
  readonly onRemove: () => void;
}

/** One secret: its name, where it comes from and its value. */
function CredentialPage(props: CredentialPageProps) {
  const gt = useGT();
  const { field, saved, sources, variables, disabled, onChange } = props;
  const { source, text } = mcpCredentialText(field);
  /** Nothing typed: the stored secret again if there is one. */
  const blank: McpCredentialField =
    saved?.kind === "stored" && saved.source === undefined
      ? { ...saved, name: field.name }
      : withMcpCredentialSource(field, null);
  const provider = sources.find(({ id }) => id === source);
  return (
    <SheetFormScrollView>
      {props.name === undefined ? null : <ListSection>{props.name}</ListSection>}
      {variables || sources.length > 0 ? (
        <ListSection title={gt({ context: "where a secret value comes from" })`Source`} separated>
          <ListChoiceRow
            label={gt({ context: "secret source: a value typed in directly" })`Value`}
            selected={source === null}
            disabled={disabled}
            onPress={() => {
              if (source !== null) onChange(blank);
            }}
          />
          {variables ? (
            <ListChoiceRow
              label={gt`Environment variable`}
              selected={source === "environment"}
              disabled={disabled}
              onPress={() => {
                if (source !== "environment")
                  onChange(withMcpCredentialSource(field, "environment"));
              }}
            />
          ) : null}
          {sources.map(({ id, label }) => (
            <ListChoiceRow
              key={id}
              label={label}
              selected={source === id}
              disabled={disabled}
              onPress={() => {
                if (source !== id) onChange(withMcpCredentialSource(field, id));
              }}
            />
          ))}
        </ListSection>
      ) : null}
      <ListSection>
        {source === null ? (
          <ListInputRow
            key="value"
            label={gt`Value`}
            {...(props.label.trim() === ""
              ? {}
              : { accessibilityLabel: gt`Value of ${{ name: props.label }}` })}
            value={text}
            keyboard="verbatim"
            secret
            stored={field.kind === "stored"}
            disabled={disabled}
            onChangeText={(value) =>
              onChange(value === "" ? blank : withMcpCredentialText(field, value))
            }
          />
        ) : (
          <ListInputRow
            key={source}
            label={
              source === "environment"
                ? gt`Variable`
                : gt({ context: "points at a value in a secret provider" })`Reference`
            }
            {...(props.label.trim() === ""
              ? {}
              : { accessibilityLabel: gt`${{ label: props.label }} reference` })}
            value={text}
            keyboard="verbatim"
            placeholder={
              source === "environment" ? "${TOKEN}" : (provider?.referencePlaceholder ?? "")
            }
            disabled={disabled}
            onChangeText={(value) => onChange(withMcpCredentialText(field, value))}
          />
        )}
      </ListSection>
      <ListSection>
        <ListActionRow
          icon="trash"
          tone="danger"
          label={props.removeLabel}
          disabled={disabled}
          onPress={props.onRemove}
        />
      </ListSection>
    </SheetFormScrollView>
  );
}
