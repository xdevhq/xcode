import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  accessFailureMessage,
  type AccessClientRow,
  type AccessEnvironment,
  accessPlaceLabel,
  accessPlacesKey,
  accessPlaceSummary,
  clientPageNote,
  clientPermissions,
  sessionRevocationCopy,
  withUnansweredPlaces,
} from "@xcode/client-runtime/access-matrix";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@xcode/client-runtime/state/runtime";
import type { AccessClientSession } from "@xcode/client-runtime/environment-access";
import { AuthAccessWriteScope } from "@xcode/contracts";
import type { AuthSessionId } from "@xcode/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { EnvironmentMachineSymbol } from "../../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { appAtomRegistry } from "../../../state/atom-registry";
import { authEnvironment } from "../../../state/auth";
import { readEnvironmentScope } from "../../../state/session";
import { MatrixListRow } from "../components/EnvironmentMatrix";
import { SettingsSection } from "../components/SettingsSection";
import { useAccessClients } from "./accessClients";
import { PairingLinkDetails } from "./PairingLinkDetails";
import { PermissionTable } from "./PermissionTable";
import { AccessPage } from "./SettingsAccessRouteScreen";

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });

/** One client: what each environment says about it, and how to end its access. */
export function SettingsAccessClientRouteScreen({
  route,
}: StaticScreenProps<{ readonly clientKey: string }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const access = useAccessClients();
  const listed = access.rows.find(({ key }) => key === route.params.clientKey);
  const [seen, setSeen] = useState(listed);
  const row = withUnansweredPlaces(listed, seen, access.environments);
  if (accessPlacesKey(row) !== accessPlacesKey(seen)) setSeen(row);
  // Keeps the title once the client is revoked.
  const [name, setName] = useState(row?.name);
  if (row !== undefined && row.name !== name) setName(row.name);
  return (
    <AccessPage
      title={row?.kind === "link" ? gt`Pairing link` : (name ?? gt`Client`)}
      subtitle={row != null && row.machine !== null ? gt`Linked machine` : null}
    >
      {row === undefined ? (
        <Text className="px-2 text-base text-foreground-muted">
          {route.params.clientKey.startsWith("link:")
            ? gt`This pairing link has been used, revoked, or has expired.`
            : gt`This client isn't listed by any connected environment.`}
        </Text>
      ) : (
        <>
          {row.kind !== "link" ? (
            <Client row={row} nowMs={access.nowMs} />
          ) : row.link === null ? null : (
            <PairingLinkDetails
              environment={row.places[0]!.environment}
              link={row.link}
              onRevoked={() => {
                if (navigation.isFocused()) navigation.goBack();
              }}
              onCreateLink={(environmentId) =>
                navigation.navigate("SettingsPairingLink", { environmentId })
              }
            />
          )}
        </>
      )}
    </AccessPage>
  );
}

function Client({ row, nowMs }: { readonly row: AccessClientRow; readonly nowMs: number }) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  /** The session being revoked. */
  const [busy, setBusy] = useState<AuthSessionId | null>(null);
  const revoke = async (environment: AccessEnvironment, sessionId: AuthSessionId) => {
    const { environmentId } = environment;
    if (!readEnvironmentScope(environmentId, AuthAccessWriteScope)) return;
    setBusy(sessionId);
    const result = await runAtomCommand(
      appAtomRegistry,
      authEnvironment.revokeClient,
      { environmentId, input: { sessionId } },
      { reportFailure: false },
    );
    setBusy(null);
    if (result._tag === "Success") {
      if (row.places.length === 1 && navigation.isFocused()) navigation.goBack();
    } else if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not revoke client access`,
        accessFailureMessage(squashAtomCommandFailure(result), environment.label, messages) ??
          gt`The action could not be completed. Try again.`,
      );
    }
  };
  const askRevoke = (environment: AccessEnvironment, session: AccessClientSession) =>
    void Dialog.confirm({
      ...sessionRevocationCopy({ environment, session }, formatDate, messages),
      confirmText: gt`Revoke`,
      destructive: true,
      onConfirm: () => void revoke(environment, session.sessionId),
    });
  const footer = clientPageNote(row, messages);
  const permissions = clientPermissions(row);

  return (
    <>
      <SettingsSection
        separated
        title={
          row.kind === "sessions" && row.machine === null && row.places.length > 1
            ? gt`Sessions`
            : gt`Has access to`
        }
        {...(footer === null ? {} : { footer })}
      >
        {row.places.map((place) => {
          const { environment, session } = place;
          const canRevoke =
            row.kind === "sessions" &&
            session !== null &&
            environment.canWrite &&
            environment.read === "ready";
          return (
            <PlaceRow
              key={session?.sessionId ?? environment.environmentId}
              environment={environment}
              details={accessPlaceSummary(place, formatDate, messages)}
              value={accessPlaceLabel(place, nowMs, messages)}
              revoking={session !== null && busy === session.sessionId}
              disabled={busy !== null}
              onRevoke={canRevoke ? () => askRevoke(environment, session) : undefined}
            />
          );
        })}
      </SettingsSection>
      {permissions.length === 0 ? null : (
        <PermissionTable title={gt`Permissions`} environments={permissions} />
      )}
    </>
  );
}

function PlaceRow(props: {
  readonly environment: AccessEnvironment;
  readonly details: string | null;
  readonly value: string;
  readonly revoking?: boolean;
  readonly disabled?: boolean;
  readonly onRevoke: (() => void) | undefined;
}) {
  const gt = useGT();
  const { environment, details, value, onRevoke } = props;
  return (
    <MatrixListRow
      oneLine
      leading={
        <EnvironmentMachineSymbol
          kind={environment.machine}
          size={22}
          tintColorClassName="accent-icon-muted"
        />
      }
      title={environment.label}
      {...(onRevoke === undefined
        ? { note: details === null ? null : { tone: "muted" as const, text: details }, value }
        : {
            note: { tone: "muted" as const, text: [value, details].filter(Boolean).join(" · ") },
            action: props.revoking ? gt`Revoking…` : gt`Revoke`,
            actionTone: "danger" as const,
            disabled: props.disabled === true,
            onPress: onRevoke,
          })}
    />
  );
}
