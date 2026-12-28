import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type OrchestrationV2McpCatalogSignIn,
  type ThreadId,
} from "@xcode/contracts";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  mcpCatalogSignInState,
  mcpCatalogSignInTarget,
} from "@xcode/client-runtime/mcp-catalog-sign-in";
import { T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { mcpCatalogEnvironment } from "../../state/resources";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { McpSignInCardFrame, McpSignInRow } from "./McpSignInCard";

interface McpCatalogSignInCardProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly notice: OrchestrationV2McpCatalogSignIn;
}

/** The sign-in to a server in Resources, from the chat whose agent goes without it. */
export function McpCatalogSignInCard(props: McpCatalogSignInCardProps) {
  const allowed = useAtomValue(
    mcpCatalogEnvironment.oauthBegin.permissionAtom(props.environmentId),
  );
  return allowed ? (
    <PermittedSignInCard {...props} />
  ) : (
    <McpSignInRow server={props.notice.server} signedIn={false} />
  );
}

function PermittedSignInCard({ environmentId, threadId, notice }: McpCatalogSignInCardProps) {
  const gt = useGT();
  const m = useMessages();
  const { server, logicalServerId } = notice;
  const target = { environmentId, input: mcpCatalogSignInTarget(threadId, notice) };
  useAtomMount(mcpCatalogEnvironment.sessionForThread({ environmentId, input: { threadId } }));
  const state = mcpCatalogSignInState(
    useEnvironmentQuery(mcpCatalogEnvironment.oauthStatus(target), m),
  );
  const begin = useAtomCommand(mcpCatalogEnvironment.oauthBegin, { reportFailure: false });
  const canDismiss = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const dismissed = useAtomValue(
    serverEnvironment.settingsValueAtom(environmentId),
  )?.dismissedMcpSignIns;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (state === "signed-in" || state === "gone" || state === "checking")
    return <McpSignInRow server={server} signedIn={state === "signed-in"} />;

  // A browser may block the page, which opens only after the environment has named it.
  const open = (url: string) => {
    setError(null);
    ensureLocalApi()
      .shell.openExternal(url)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
  };
  const start = async () => {
    setBusy(true);
    setError(null);
    const result = await begin(target);
    setBusy(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    setPage(result.value.authorizationUrl);
    open(result.value.authorizationUrl);
  };
  const waiting = state === "open";
  return (
    <McpSignInCardFrame
      server={server}
      note={waiting ? <T>Waiting for you to approve access in your browser…</T> : undefined}
      action={
        <span className="flex shrink-0 items-center gap-1.5">
          {!waiting &&
          canDismiss &&
          dismissed !== undefined &&
          !dismissed.includes(logicalServerId) ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={gt`Don't ask to sign in to ${{ server }} again`}
              onClick={() =>
                void updateSettings({
                  environmentId,
                  input: { patch: { dismissedMcpSignIns: [...dismissed, logicalServerId] } },
                })
              }
            >
              <T>Don't ask again</T>
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant={waiting ? "outline" : "default"}
            disabled={busy}
            // The page of a sign-in that another device opened isn't known here.
            onClick={() => (waiting && page !== null ? open(page) : void start())}
          >
            {waiting ? (
              <>
                <ExternalLinkIcon aria-hidden />
                <T>Open sign-in page</T>
              </>
            ) : (
              <T>Sign in</T>
            )}
          </Button>
        </span>
      }
    >
      {error !== null ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </McpSignInCardFrame>
  );
}
