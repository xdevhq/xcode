import type { EnvironmentId, HarnessThreadId, ThreadId } from "@xcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { McpServerIcon } from "../McpServerIcon";
import { Button } from "../ui/button";
import { useMcpSignInDialog } from "./McpSignInDialog";
import { WorkLogRow } from "./WorkLog";

/**
 * The sign-in that finishes a server an agent just added for the user: a card with the server's
 * icon and address, settling into a quiet row once Xcode holds the sign-in.
 */
export function McpSignInCard({
  environmentId,
  threadId,
  harnessThreadId,
  server,
  noticeAt,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly harnessThreadId: HarnessThreadId;
  readonly server: string;
  /** When the environment raised the notice, in epoch milliseconds. */
  readonly noticeAt: number;
}) {
  const m = useMessages();
  const allowed = useAtomValue(threadEnvironment.mcpSignInStart.permissionAtom(environmentId));
  const signedInHere = useAtomValue(
    threadEnvironment.mcpSignedInAtom(environmentId, { threadId, server, noticeAt }),
  );
  // The icon and address Settings → Tools shows; absent for a server only the agent configures.
  const gateway = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({ environmentId, input: {} }),
    m,
  ).data;
  const listed = gateway?.servers.find((candidate) => candidate.name === server);
  // Another client may have signed X in. That grant serves this thread only through the gateway.
  const signedIn = signedInHere || (gateway?.enabled === true && listed?.signIn === "signed-in");
  const start = useAtomCommand(threadEnvironment.mcpSignInStart, { reportFailure: false });
  const complete = useAtomCommand(threadEnvironment.mcpSignInComplete, { reportFailure: false });
  const input = { threadId, harnessThreadId, server };
  const { begin, dialog } = useMcpSignInDialog({
    server,
    start: async () => {
      const result = await start({ environmentId, input });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value.authorizationUrl };
    },
    complete: async (callbackUrl) => {
      const result = await complete({ environmentId, input: { ...input, callbackUrl } });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value };
    },
  });
  if (signedIn || !allowed) {
    return (
      <McpSignInRow server={server} icon={listed?.icon} signedIn={signedIn}>
        {dialog}
      </McpSignInRow>
    );
  }
  return (
    <McpSignInCardFrame
      server={server}
      icon={listed?.icon}
      summary={listed?.summary}
      action={
        <Button type="button" size="xs" className="shrink-0" onClick={() => void begin()}>
          <T>Sign in</T>
        </Button>
      }
    >
      {dialog}
    </McpSignInCardFrame>
  );
}

/** The quiet row a sign-in card settles into, and what people who can't sign in see. */
export function McpSignInRow({
  server,
  icon,
  signedIn,
  children,
}: {
  readonly server: string;
  readonly icon?: ComponentProps<typeof McpServerIcon>["icon"];
  readonly signedIn: boolean;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  return (
    <WorkLogRow
      data-v2-item-type="system_notice"
      icon={<McpServerIcon icon={icon} />}
      label={
        <span className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
          <span className="truncate">
            {signedIn
              ? gt`Signed in to ${{ server }}`
              : gt`${{ server }} needs a sign-in in X Code`}
          </span>
          {signedIn ? (
            <CheckIcon aria-hidden className="size-3.5 shrink-0 text-success-foreground" />
          ) : null}
        </span>
      }
    >
      {children}
    </WorkLogRow>
  );
}

export function McpSignInCardFrame({
  server,
  icon,
  summary,
  action,
  note,
  children,
}: {
  readonly server: string;
  readonly icon?: ComponentProps<typeof McpServerIcon>["icon"];
  readonly summary?: string | undefined;
  readonly action: ReactNode;
  /** Replaces the line that says why the sign-in is needed. */
  readonly note?: ReactNode;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  return (
    <div
      data-v2-item-type="system_notice"
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background">
          <McpServerIcon icon={icon} className="size-5" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="truncate text-sm font-medium text-foreground">
            {gt`Sign in to ${{ server }}`}
          </p>
          {summary ? (
            <p dir="auto" className="truncate text-xs text-muted-foreground">
              {summary}
            </p>
          ) : null}
        </div>
        {action}
      </div>
      <p className="text-sm text-muted-foreground">
        {note ?? (
          <T>The agent needs this sign-in to use the server. You'll finish it in your browser.</T>
        )}
      </p>
      {children}
    </div>
  );
}
