import { useAtomValue } from "@effect/atom-react";
import {
  type AccessEnvironment,
  permissionRows,
  permissionsSummary,
  previewTunnelTargets,
} from "@xcode/client-runtime/access-matrix";
import {
  environmentWriteFailure,
  matrixState,
  matrixStateLabel,
  writeToEnvironments,
} from "@xcode/client-runtime/environment-matrix";
import { scopedSwitch } from "@xcode/client-runtime/scoped-switch";
import { runAtomCommand } from "@xcode/client-runtime/state/runtime";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { textDirection } from "../../textDirection";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Switch } from "../ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { accessEnvironmentsAtom } from "./accessEnvironments";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export const ACCESS_SETTINGS_SECTION_ID = "access-settings";

/** A switch that writes to every environment at once, and what this client may do on each. */
export function AccessSettingsSection() {
  const gt = useGT();
  const m = useMessages();
  const environments = useAtomValue(accessEnvironmentsAtom).filter(({ online }) => online);
  const [showsPermissions, setShowsPermissions] = useState(false);
  const summary = permissionsSummary(environments);
  if (environments.length === 0) return null;
  return (
    <>
      <SettingsSection
        id={ACCESS_SETTINGS_SECTION_ID}
        title={gt`Settings`}
        description={gt`A change applies to every environment that is connected and allows it.`}
      >
        <PreviewTunnelSwitch environments={environments} />
        <SettingsRow
          title={gt`Your permissions`}
          description={summary === null ? gt`Checking…` : m(summary)}
          control={
            <Button size="sm" variant="outline" onClick={() => setShowsPermissions(true)}>
              <T>Show</T>
            </Button>
          }
        />
      </SettingsSection>
      <Dialog open={showsPermissions} onOpenChange={setShowsPermissions}>
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{gt`Your permissions`}</DialogTitle>
            <DialogDescription>{gt`What this client may do on each environment.`}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Permissions environments={environments} />
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function Permissions({
  environments,
}: {
  readonly environments: ReadonlyArray<AccessEnvironment>;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <Table aria-label={gt`Your permissions`}>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{gt`Permission`}</TableHead>
          {environments.map(({ environmentId, label }) => (
            <TableHead key={environmentId} scope="col">
              <span dir={textDirection(label)}>{label}</span>
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {permissionRows(environments, m).map((row) => (
          <TableRow key={row.key}>
            <TableCell>{row.name}</TableCell>
            {environments.map((environment) => (
              <TableCell key={environment.environmentId}>
                {m(matrixStateLabel(matrixState(row, environment)))}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function PreviewTunnelSwitch(props: { readonly environments: ReadonlyArray<AccessEnvironment> }) {
  const gt = useGT();
  const m = useMessages();
  const { title } = useSearchableSetting()("preview-tunnel");
  const [pending, setPending] = useState<{ readonly on: boolean; readonly busy: boolean } | null>(
    null,
  );
  const targets = previewTunnelTargets(props.environments);
  const state = scopedSwitch(targets, m);
  // Keeps showing what was picked until every environment reports it back.
  if (pending !== null && !pending.busy && state.writes(pending.on).length === 0) setPending(null);
  if (targets.length === 0) return null;

  const save = async (environments: ReadonlyArray<AccessEnvironment>, on: boolean) => {
    setPending({ on, busy: true });
    const outcome = await writeToEnvironments(environments, ({ environmentId }) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch: { enablePreviewTunnel: on } } },
        { reportFailure: false },
      ),
    );
    const failure = environmentWriteFailure(outcome, m);
    setPending(failure === null ? { on, busy: false } : null);
    if (failure === null) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: failure.title,
        description: failure.message,
        actionProps: {
          children: gt`Try again`,
          onClick: () =>
            void save(
              outcome.failed.map(({ environment }) => environment),
              on,
            ),
        },
      }),
    );
  };
  const mixed = pending === null && state.mixed;
  return (
    <SettingsRow
      title={title}
      description={gt`Lets other devices open an environment's local servers. Off: browser tabs stream from it instead.`}
      status={
        pending !== null || state.note === null ? null : (
          <span className="block whitespace-pre-line text-muted-foreground">
            {state.mixed ? state.note : (state.details ?? state.note)}
          </span>
        )
      }
      control={
        <Switch
          aria-label={title}
          aria-busy={pending?.busy === true}
          mixed={mixed}
          checked={pending?.on ?? state.value}
          disabled={state.disabled}
          onCheckedChange={(on) => {
            if (pending?.busy !== true) void save(state.writes(on), on);
          }}
        />
      }
    />
  );
}
