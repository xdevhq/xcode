import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type McpCatalogOAuthTarget,
} from "@xcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@xcode/client-runtime/errors";
import type { mcpCatalogSignInState } from "@xcode/client-runtime/mcp-catalog-sign-in";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@xcode/client-runtime/state/runtime";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { ScrollView } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { mcpCatalogEnvironment } from "../../state/resources";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * Signs in to a server in Resources, from its settings or the chat whose agent goes without it. The
 * browser reports back to the environment, so there is nothing to paste.
 */
export function McpCatalogSignInSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly server: string;
  readonly target: McpCatalogOAuthTarget;
  readonly state: ReturnType<typeof mcpCatalogSignInState>;
  /** Opened by a chat's notice, which can be stopped. */
  readonly asked: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const { environmentId, server, target } = props;
  const { logicalServerId } = target;
  const begin = useAtomCommand(mcpCatalogEnvironment.oauthBegin, {
    label: "start MCP sign-in",
    reportFailure: false,
    reportDefect: false,
  });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "stop MCP sign-in notices",
    reportFailure: false,
    reportDefect: false,
  });
  const canDismiss = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const dismissed = useAtomValue(
    serverEnvironment.settingsValueAtom(environmentId),
  )?.dismissedMcpSignIns;
  const [page, setPage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A result that lands after the sheet closed must not open a browser or report anything.
  const closed = useRef(false);
  const [open, setOpen] = useState(true);
  const close = () => {
    closed.current = true;
    setOpen(false);
  };
  const failed = (result: AtomCommandResult<unknown, unknown> & { readonly _tag: "Failure" }) => {
    if (isAtomCommandInterrupted(result)) return;
    setError(
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("The sign-in couldn't continue. Try again.")),
    );
  };
  const waiting = props.state === "open";
  const openSignInPage = async () => {
    setError(null);
    let url = waiting ? page : null;
    if (url === null) {
      setBusy(true);
      const result = await begin({ environmentId, input: target });
      if (closed.current) return;
      setBusy(false);
      if (result._tag === "Failure") {
        failed(result);
        return;
      }
      url = result.value.authorizationUrl;
      setPage(url);
    }
    if (!(await tryOpenExternalUrl(url, "provider-auth"))) {
      setError(gt`Could not open the sign-in page.`);
    }
  };
  const signedIn = props.state === "signed-in";

  return (
    <Sheet
      title={gt`Sign in to ${{ server }}`}
      open={open}
      onClose={() => {
        closed.current = true;
        props.onClose();
      }}
    >
      <ScrollView
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
      >
        <Text
          accessibilityLiveRegion="polite"
          className="font-sans text-sm leading-5 text-foreground-muted"
        >
          {signedIn ? (
            gt`Signed in to ${{ server }}`
          ) : waiting ? (
            <T>Waiting for you to approve access in your browser…</T>
          ) : !props.asked ? (
            <T>You'll finish in your browser.</T>
          ) : (
            <T>The agent needs this sign-in to use the server. You'll finish it in your browser.</T>
          )}
        </Text>
        {signedIn ? null : (
          <Button
            label={waiting ? gt`Open sign-in page` : gt`Sign in`}
            icon="globe"
            tone={waiting ? "secondary" : "primary"}
            loading={busy}
            disabled={busy}
            onPress={() => void openSignInPage()}
            fullWidth
          />
        )}
        {error !== null ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="font-sans text-sm text-danger-foreground"
          >
            {error}
          </Text>
        ) : null}
        {props.asked &&
        !signedIn &&
        !waiting &&
        canDismiss &&
        dismissed !== undefined &&
        !dismissed.includes(logicalServerId) ? (
          <Button
            label={gt`Don't ask again`}
            tone="secondary"
            disabled={busy}
            onPress={async () => {
              setBusy(true);
              setError(null);
              const result = await updateSettings({
                environmentId,
                input: { patch: { dismissedMcpSignIns: [...dismissed, logicalServerId] } },
              });
              if (closed.current) return;
              setBusy(false);
              if (result._tag === "Success") close();
              else failed(result);
            }}
            fullWidth
          />
        ) : null}
        <Button
          label={signedIn ? gt`Done` : gt`Cancel`}
          tone="secondary"
          onPress={close}
          fullWidth
        />
      </ScrollView>
    </Sheet>
  );
}
