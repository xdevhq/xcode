import {
  isUndecidedMcpTransport,
  type McpCatalogDefinition,
  type McpCatalogSnapshot,
  type McpServerId,
  ProjectId,
  type HarnessInstanceId,
  type ThreadId,
} from "@xcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as KeyedLock from "@xcode/shared/KeyedLock";
import { McpHarnessSessions } from "@xcode/harness-core/server/McpHarnessSessions";
import { McpCatalogService } from "./McpCatalogService.ts";
import { McpCatalogGateway, type McpCatalogGatewaySession } from "./McpCatalogGateway.ts";
import * as McpSignInNotices from "./McpSignInNotices.ts";
import * as ServerSettings from "../serverSettings.ts";
import { McpSessionRegistry } from "./McpSessionRegistry.ts";
import { ProjectMcpSecretStore, credentialOwnerIdForDefinition } from "./ProjectMcpSecretStore.ts";
import { ProjectMcpOAuth } from "./ProjectMcpOAuth.ts";
import { resolveSessionCatalog } from "./McpCatalogResolver.ts";

const signedOutOf = ({ failures }: McpCatalogGatewaySession) =>
  failures.flatMap(({ logicalServerId, signIn }) => (signIn ? [logicalServerId] : []));

const make = Effect.gen(function* () {
  const catalog = yield* McpCatalogService;
  const gateway = yield* McpCatalogGateway;
  const sessions = yield* McpHarnessSessions;
  const registry = yield* McpSessionRegistry;
  const secrets = yield* ProjectMcpSecretStore;
  const oauth = yield* ProjectMcpOAuth;
  const notices = yield* McpSignInNotices.McpSignInNotices;
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const prepareLock = yield* KeyedLock.make<ThreadId>();
  const scope = yield* Effect.scope;
  let undecidedHandler: Effect.Effect<void> = Effect.void;
  const stage = Effect.fn("McpCatalogApplicationService.stage")(function* (
    snapshot: McpCatalogSnapshot,
  ) {
    const config = yield* sessions.read(snapshot.threadId);
    if (!config?.nativeRuntimeId || config.harnessInstanceId !== snapshot.harnessInstanceId)
      return false;
    const existing = yield* gateway.resolveHarnessSession(
      config.harnessSessionId,
      snapshot.catalogSessionId,
    );
    if (
      existing?.revision === snapshot.desiredRevision &&
      existing.runtimeId === config.nativeRuntimeId
    )
      return true;
    yield* gateway.applyCatalogRevision({
      catalogSessionId: snapshot.catalogSessionId,
      threadId: snapshot.threadId,
      harnessInstanceId: snapshot.harnessInstanceId,
      harnessSessionId: config.harnessSessionId,
      runtimeId: config.nativeRuntimeId,
      revision: snapshot.desiredRevision,
      workspaceCwd: config.workspaceCwd,
      entries: resolveSessionCatalog({
        desired: snapshot.desired,
        harnessInstanceId: snapshot.harnessInstanceId,
        harnessCapability: "live",
      }),
    });
    const replaced = yield* sessions.replaceIfCurrent(
      {
        threadId: config.threadId,
        harnessSessionId: config.harnessSessionId,
        nativeRuntimeId: config.nativeRuntimeId,
      },
      { ...config, catalogRevision: snapshot.desiredRevision },
    );
    // Only now: the agent may list its tools at once, and that acknowledges this revision.
    if (replaced) yield* gateway.announceTools(config.harnessSessionId);
    return replaced;
  });
  /** Asks the user to sign in to `ids`, in the thread whose agent goes without them. */
  const askToSignIn = Effect.fn("McpCatalogApplicationService.askToSignIn")(
    function* (
      session: McpCatalogGatewaySession,
      ids: ReadonlyArray<McpServerId>,
      refused: boolean,
    ) {
      if (ids.length === 0) return;
      const snapshot = yield* catalog.activeSessionForThread(session.threadId);
      if (snapshot === undefined) return;
      const projectId = ProjectId.make(yield* catalog.threadProject(session.threadId));
      const inherited = new Set(snapshot.baseline.map(({ definitionId }) => definitionId));
      for (const entry of session.entries)
        if (ids.includes(entry.logicalServerId))
          yield* notices.announceCatalog(
            session.threadId,
            {
              server: entry.name,
              projectId,
              logicalServerId: entry.logicalServerId,
              transportDefinitionId: entry.transportDefinitionId,
              ...(inherited.has(entry.transportDefinitionId)
                ? {}
                : { mcpCatalogSessionId: session.catalogSessionId }),
            },
            refused,
          );
    },
    (effect) => Effect.ignore(effect),
  );
  const record = Effect.fn("McpCatalogApplicationService.record")(function* (
    snapshot: McpCatalogSnapshot,
  ) {
    const config = yield* sessions.read(snapshot.threadId);
    const receipt = yield* sessions.readCatalogEndpointReceipt(snapshot.threadId);
    const binding = config
      ? yield* registry.resolveNativeRuntime(config.harnessSessionId)
      : undefined;
    const applied =
      binding?.runtimeId === config?.nativeRuntimeId &&
      binding !== undefined &&
      config?.nativeRuntimeId !== undefined &&
      receipt?.nativeRuntimeId === config.nativeRuntimeId &&
      receipt.harnessSessionId === config.harnessSessionId &&
      receipt.catalogRevision === snapshot.desiredRevision;
    const status = applied
      ? "applied"
      : config?.appliesMcpCatalogOnTurn ||
          (config !== undefined && gateway.isListening(config.harnessSessionId))
        ? "pending"
        : "restart-required";
    const session = config
      ? yield* gateway.resolveHarnessSession(config.harnessSessionId, snapshot.catalogSessionId)
      : undefined;
    yield* catalog.recordApplication({
      threadId: snapshot.threadId,
      mcpCatalogSessionId: snapshot.catalogSessionId,
      revision: snapshot.desiredRevision,
      status,
      failures: session?.failures ?? [],
      ...(status === "restart-required"
        ? { reason: "Restart the harness session to load the current MCP catalog." }
        : {}),
    });
    if (session) yield* askToSignIn(session, signedOutOf(session), false);
    const failed = new Set(session?.failures.map(({ logicalServerId }) => logicalServerId));
    if (
      session?.entries.some(
        ({ logicalServerId, transport }) =>
          failed.has(logicalServerId) && isUndecidedMcpTransport(transport),
      )
    )
      // On its own: what it decides is applied under the lock this runs in.
      yield* undecidedHandler.pipe(Effect.forkIn(scope));
  });
  /** A command server first runs, and first fails, after its catalog was applied. */
  const recordFailures = (threadId: ThreadId) =>
    prepareLock
      .withLock(
        threadId,
        Effect.gen(function* () {
          const snapshot = yield* catalog.activeSessionForThread(threadId);
          // Before the harness confirms the catalog, the confirmation records them.
          if (
            snapshot?.application?.status === "applied" &&
            snapshot.application.revision === snapshot.desiredRevision
          )
            yield* record(snapshot);
        }),
      )
      .pipe(Effect.ignore);
  const reconcile = Effect.fn("McpCatalogApplicationService.reconcile")(function* () {
    const definitions = yield* catalog.retainedDefinitions();
    yield* secrets.reconcile(
      definitions.map((definition) => {
        const owner = credentialOwnerIdForDefinition(
          definition.logicalServerId,
          definition.definitionId,
        );
        return {
          id: owner,
          transport: definition.transport,
          ...(definition.transport.type !== "stdio" &&
          definition.transport.authorization.type === "oauth"
            ? { oauthStateOwnerId: owner }
            : {}),
        };
      }),
    );
  });
  /** A catalog that can't be replaced stays active, but never with a server it should have lost. */
  const closeRemoved = Effect.fn("McpCatalogApplicationService.closeRemoved")(function* (
    snapshot: McpCatalogSnapshot,
  ) {
    const wanted = new Set(snapshot.desired.map(({ logicalServerId }) => logicalServerId));
    const session = yield* gateway.resolveCatalogSession(snapshot.catalogSessionId);
    if (session?.entries.some(({ logicalServerId }) => !wanted.has(logicalServerId)))
      yield* gateway.disposeCatalogSession(snapshot.catalogSessionId);
  });
  const applySnapshot = Effect.fn("McpCatalogApplicationService.applySnapshot")(function* (
    snapshot: McpCatalogSnapshot,
  ) {
    yield* stage(snapshot).pipe(
      Effect.flatMap((staged) => (staged ? record(snapshot) : Effect.void)),
      Effect.tapError(() => closeRemoved(snapshot)),
      Effect.catch(() =>
        catalog
          .recordApplication({
            threadId: snapshot.threadId,
            mcpCatalogSessionId: snapshot.catalogSessionId,
            revision: snapshot.desiredRevision,
            status: "failed",
            reason: "MCP upstream staging failed; the previous catalog remains active.",
          })
          .pipe(Effect.ignore),
      ),
    );
  });
  /** The sessions of threads whose agent is running, brought up to date with settings. */
  const runningSessions = Effect.fn("McpCatalogApplicationService.runningSessions")(function* () {
    const snapshots = yield* Effect.forEach(yield* sessions.catalogThreads, (threadId) =>
      // A thread that is gone must not keep the others from their servers.
      catalog.activeSessionForThread(threadId).pipe(Effect.orElseSucceed(() => undefined)),
    );
    return snapshots.filter((snapshot) => snapshot !== undefined);
  });
  const drain = Effect.fn("McpCatalogApplicationService.drain")(function* () {
    yield* runningSessions();
    let after: string | undefined;
    while (true) {
      const pending = yield* catalog.pendingApplications(after ? { after } : {});
      if (!pending.length) return;
      for (const snapshot of pending)
        yield* prepareLock.withLock(snapshot.threadId, applySnapshot(snapshot));
      after = pending.at(-1)!.catalogSessionId;
    }
  });
  const prepareNativeRuntime = Effect.fn("McpCatalogApplicationService.prepareNativeRuntime")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly harnessInstanceId: HarnessInstanceId;
      readonly runtimeId: string;
      readonly workspaceCwd?: string | undefined;
    }) {
      const config = yield* sessions.read(input.threadId);
      if (
        !config ||
        config.harnessInstanceId !== input.harnessInstanceId ||
        (config.nativeRuntimeId !== undefined && config.nativeRuntimeId !== input.runtimeId)
      )
        return;
      const stillCurrent = () =>
        sessions
          .read(input.threadId)
          .pipe(
            Effect.map(
              (actual) =>
                actual?.harnessSessionId === config.harnessSessionId &&
                actual.nativeRuntimeId === config.nativeRuntimeId,
            ),
          );
      const previous = yield* catalog.activeSessionForThread(input.threadId);
      if (!(yield* stillCurrent())) return;
      if (previous && previous.harnessInstanceId !== input.harnessInstanceId) {
        const oldGateway = yield* gateway.resolveCatalogSession(previous.catalogSessionId);
        if (!(yield* stillCurrent())) return;
        if (oldGateway) yield* registry.revokeHarnessSession(oldGateway.harnessSessionId);
        if (!(yield* stillCurrent())) return;
        yield* gateway.disposeCatalogSession(previous.catalogSessionId);
      }
      if (!(yield* stillCurrent())) return;
      const snapshot = yield* catalog.materializeSession(input);
      if (
        !(yield* sessions.replaceIfCurrent(
          {
            threadId: config.threadId,
            harnessSessionId: config.harnessSessionId,
            ...(config.nativeRuntimeId === undefined
              ? {}
              : { nativeRuntimeId: config.nativeRuntimeId }),
          },
          { ...config, nativeRuntimeId: input.runtimeId, workspaceCwd: input.workspaceCwd },
        ))
      )
        return;
      yield* catalog.requestApplication({
        threadId: snapshot.threadId,
        mcpCatalogSessionId: snapshot.catalogSessionId,
      });
      yield* registry.bindNativeRuntime({
        ...input,
        harnessSessionId: config.harnessSessionId,
      });
      const activeConfig = yield* sessions.read(input.threadId);
      if (
        activeConfig?.harnessSessionId === config.harnessSessionId &&
        activeConfig.nativeRuntimeId === input.runtimeId
      )
        yield* stage(snapshot);
    },
  );
  const isOwnedBy =
    (owner: McpServerId) =>
    ({ logicalServerId, definitionId }: McpCatalogDefinition) =>
      credentialOwnerIdForDefinition(logicalServerId, definitionId) === owner;
  const runningSessionsWith = (owner: McpServerId) =>
    runningSessions().pipe(
      Effect.map((snapshots) =>
        snapshots.filter((snapshot) =>
          [...snapshot.desired, ...snapshot.applied].some(isOwnedBy(owner)),
        ),
      ),
    );
  /** A server the user signed in to may ask again the next time it needs to. */
  const undismiss = Effect.fn("McpCatalogApplicationService.undismiss")(
    function* (owner: McpServerId) {
      if (Option.isNone(settings)) return;
      const { dismissedMcpSignIns } = yield* settings.value.getSettings;
      if (dismissedMcpSignIns.length === 0) return;
      const ids = new Set<string>(
        (yield* catalog.retainedDefinitions())
          .filter(isOwnedBy(owner))
          .map(({ logicalServerId }) => logicalServerId),
      );
      const kept = dismissedMcpSignIns.filter((id) => !ids.has(id));
      if (kept.length < dismissedMcpSignIns.length)
        yield* settings.value.updateSettings({ dismissedMcpSignIns: kept });
    },
    (effect) => Effect.ignore(effect),
  );
  const service = {
    /** Asks for the sign-ins a thread's agent goes without, while its turn runs. */
    announceSignIns: Effect.fn("McpCatalogApplicationService.announceSignIns")(function* (
      threadId: ThreadId,
    ) {
      const config = yield* sessions.read(threadId);
      const session = config && (yield* gateway.resolveHarnessSession(config.harnessSessionId));
      if (session) yield* askToSignIn(session, signedOutOf(session), false);
    }),
    disconnect: Effect.fn("McpCatalogApplicationService.disconnect")(function* (
      owner: McpServerId,
    ) {
      const affected = yield* runningSessionsWith(owner);
      yield* Effect.forEach(
        affected,
        (snapshot) => gateway.disposeCatalogSession(snapshot.catalogSessionId),
        { concurrency: "unbounded", discard: true },
      );
      yield* Effect.forEach(
        affected,
        (snapshot) =>
          prepareLock.withLock(
            snapshot.threadId,
            catalog
              .requestApplication({
                threadId: snapshot.threadId,
                mcpCatalogSessionId: snapshot.catalogSessionId,
              })
              .pipe(Effect.asVoid),
          ),
        { concurrency: "unbounded", discard: true },
      );
      yield* drain();
    }),
    recover: Effect.fn("McpCatalogApplicationService.recover")(function* () {
      yield* reconcile();
      yield* drain();
    }),
    /** Connects the running agents of a server again, now that it has a sign-in. */
    reconnect: Effect.fn("McpCatalogApplicationService.reconnect")(function* (owner: McpServerId) {
      yield* undismiss(owner);
      for (const { threadId, catalogSessionId } of yield* runningSessionsWith(owner)) {
        yield* prepareLock.withLock(
          threadId,
          Effect.gen(function* () {
            // Its tools are new to the agent, which only a new revision says.
            const snapshot = yield* catalog.requestApplication({
              threadId,
              mcpCatalogSessionId: catalogSessionId,
              advance: true,
            });
            yield* stage(snapshot).pipe(
              Effect.flatMap((staged) => (staged ? record(snapshot) : Effect.void)),
              Effect.catch(() =>
                catalog
                  .recordApplication({
                    threadId: snapshot.threadId,
                    mcpCatalogSessionId: snapshot.catalogSessionId,
                    revision: snapshot.desiredRevision,
                    status: "failed",
                    reason: "MCP reconnect failed; the previous catalog remains active.",
                  })
                  .pipe(Effect.ignore),
              ),
            );
          }),
        );
      }
    }),
    /** Told when a server fails that nobody could ask yet whether it takes a sign-in. */
    setUndecidedHandler: (handler: Effect.Effect<void>) => {
      undecidedHandler = handler;
    },
    requiresRestart: Effect.fn("McpCatalogApplicationService.requiresRestart")(function* (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly harnessInstanceId: HarnessInstanceId;
    }) {
      const existing = yield* catalog.activeSessionForThread(input.threadId);
      if (existing && existing.harnessInstanceId !== input.harnessInstanceId) return true;
      const snapshot = existing ?? (yield* catalog.materializeSession(input));
      const receipt = yield* sessions.readCatalogEndpointReceipt(input.threadId);
      const config = yield* sessions.read(input.threadId);
      if (snapshot.desired.length === 0 && snapshot.applied.length === 0) return false;
      return (
        receipt?.catalogRevision !== snapshot.desiredRevision ||
        receipt.nativeRuntimeId !== config?.nativeRuntimeId
      );
    }),
    prepareNativeRuntime: (input: Parameters<typeof prepareNativeRuntime>[0]) =>
      prepareLock.withLock(input.threadId, prepareNativeRuntime(input)),
    drain,
    /** Deletes stored secrets that no server, thread or project refers to anymore. */
    reconcile,
  };
  yield* Effect.acquireRelease(
    sessions.onCatalogEndpointAcknowledged((acknowledged) =>
      prepareLock
        .withLock(
          acknowledged.threadId,
          Effect.gen(function* () {
            const current = yield* sessions.read(acknowledged.threadId);
            if (
              current?.harnessSessionId !== acknowledged.harnessSessionId ||
              current.nativeRuntimeId !== acknowledged.nativeRuntimeId ||
              current.catalogRevision !== acknowledged.catalogRevision
            )
              return;
            const snapshot = yield* catalog.activeSessionForThread(acknowledged.threadId);
            if (snapshot) yield* applySnapshot(snapshot);
          }),
        )
        .pipe(Effect.ignore),
    ),
    (dispose) => Effect.sync(dispose),
  );
  // An agent that listed the tools of a revision knows them; it needs no new session for it.
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      gateway.onToolsListed((listed) =>
        Effect.gen(function* () {
          const config = yield* sessions.read(listed.threadId);
          if (
            config?.harnessSessionId === listed.harnessSessionId &&
            config.catalogRevision === listed.revision &&
            (yield* sessions.readCatalogEndpointReceipt(listed.threadId))?.catalogRevision !==
              listed.revision
          )
            yield* sessions.acknowledgeCatalogEndpoint(config);
        }),
      ),
    ),
    (dispose) => Effect.sync(dispose),
  );
  yield* Effect.acquireRelease(
    Effect.sync(() => gateway.onSignInRefused((session, id) => askToSignIn(session, [id], true))),
    (dispose) => Effect.sync(dispose),
  );
  yield* Effect.acquireRelease(
    Effect.sync(() => gateway.onFailuresChanged(recordFailures)),
    (dispose) => Effect.sync(dispose),
  );
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      oauth.setAuthorizedHandler((owner) => service.reconnect(owner).pipe(Effect.ignore));
    }),
    () =>
      Effect.sync(() => {
        oauth.setAuthorizedHandler(undefined);
      }),
  );
  return service;
});
export class McpCatalogApplicationService extends Context.Service<
  McpCatalogApplicationService,
  Effect.Success<typeof make>
>()("xcode/mcp/McpCatalogApplicationService") {}
export const layer = Layer.effect(McpCatalogApplicationService, make);
