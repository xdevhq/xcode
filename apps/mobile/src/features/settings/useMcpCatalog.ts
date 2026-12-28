import { RegistryContext } from "@effect/atom-react";
import type { McpWriteBaseline } from "@xcode/client-runtime/mcp-catalog-editor";
import { mcpCatalogDestinationView } from "@xcode/client-runtime/mcp-catalog-forms";
import { describeResourceFailure } from "@xcode/client-runtime/resource-actions";
import {
  type AtomCommand,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@xcode/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@xcode/contracts";
import { useContext, useRef, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { mcpCatalogEnvironment } from "../../state/resources";

/**
 * The MCP servers one destination has: the environment's, a project's with its overrides, or a
 * thread session's on top of what it started from. A thread without a session shows its project's
 * servers and nothing to edit.
 */
export function useMcpCatalogView(target: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
}) {
  const { environmentId, projectId, threadId } = target;
  const global = useEnvironmentQuery(
    mcpCatalogEnvironment.read({
      environmentId,
      input: { scope: "global", scopeId: environmentId },
    }),
  );
  const project = useEnvironmentQuery(
    projectId === null
      ? null
      : mcpCatalogEnvironment.read({
          environmentId,
          input: { scope: "project", scopeId: projectId },
        }),
  );
  const threadSession = useEnvironmentQuery(
    threadId === null
      ? null
      : mcpCatalogEnvironment.sessionForThread({ environmentId, input: { threadId } }),
  );
  const snapshot = threadSession.data?.snapshot ?? null;
  const session = useEnvironmentQuery(
    snapshot === null
      ? null
      : mcpCatalogEnvironment.read({
          environmentId,
          input: { scope: "session", scopeId: snapshot.catalogSessionId },
        }),
  );
  const view = mcpCatalogDestinationView({
    environmentId,
    projectId,
    threadId,
    global: global.data,
    project: project.data,
    snapshot,
    session: session.data,
  });
  const scope = view?.scope ?? null;
  const own = { global, project, session }[scope?.scope ?? "global"];
  const baseline: McpWriteBaseline | null =
    scope === null || own.data === null ? null : { ...scope, revision: own.data.revision };
  return {
    rows: view?.rows ?? null,
    baseline,
    snapshot,
    session,
    failed:
      [global, project, threadSession, session].find(({ error, data }) => error && !data) ?? null,
    refresh: own.refresh,
  };
}

/** One command at a time; a failure stays with the action it belongs to. */
export function useMcpCommand() {
  const registry = useContext(RegistryContext);
  const busy = useRef(false);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ readonly key: string; readonly text: string } | null>(
    null,
  );
  return {
    pendingKey,
    busy: pendingKey !== null,
    failureFor: (key: string) => (failure?.key === key ? failure.text : undefined),
    fail: (key: string, text: string) => setFailure({ key, text }),
    run: async <W, A, E>(
      key: string,
      command: AtomCommand<W, A, E>,
      input: W,
    ): Promise<{ readonly ok: true; readonly value: A } | { readonly ok: false }> => {
      if (busy.current) return { ok: false };
      busy.current = true;
      setPendingKey(key);
      setFailure(null);
      const result = await runAtomCommand(registry, command, input, { reportFailure: false });
      busy.current = false;
      setPendingKey(null);
      if (result._tag === "Success") return { ok: true, value: result.value };
      if (!isAtomCommandInterrupted(result))
        setFailure({ key, text: describeResourceFailure(squashAtomCommandFailure(result)) });
      return { ok: false };
    },
  };
}

export type McpCommandRunner = ReturnType<typeof useMcpCommand>;
