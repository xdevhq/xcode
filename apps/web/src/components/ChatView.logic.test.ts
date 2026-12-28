import { deriveRevertTurnCountByUserMessageId } from "../session-logic";
import { findRevertCheckpoint } from "@xcode/client-runtime/state/thread-checkpoints";
import { rewindFileRestore } from "@xcode/client-runtime/state/thread-repositories";
import { rewindToMessage } from "./chat/chatViewSend";
import * as session from "../state/session";
import {
  environmentContextReference,
  responseContextRecord,
  responseContextReference,
  reviewCommentContextRecord,
  terminalContextRecord,
  threadContextReference,
  attachmentContextRecord,
  previewAnnotationContextRecord,
  previewAnnotationContextReference,
  previewAnnotationFromRecord,
} from "../lib/composerContextRecords";
import {
  environmentContextRecord,
  threadContextRecord,
} from "@xcode/shared/composerContextReferences";
import {
  planComposerTurn,
  nextCompactLauncherThreadKey,
  resolveThreadErrorBanner,
  deriveAvailableRevertTurnCounts,
  hasThreadStartCheckpoint,
  snapshotComposerSend,
  resolveProactiveSubagentsOfferRevision,
  resolveProactiveTurnDiffRevision,
} from "./ChatView.logic";
import {
  deriveProactiveSubagentsKey,
  reconcileProjectedSubagent,
} from "./chat/threadSubagentsPanel.logic";
import { NodeId, TurnItemId, ChatAttachmentId, ComposerContextId } from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import { HarnessDriverKind, type ServerHarness } from "@xcode/contracts";
import { deriveHarnessInstanceEntries } from "../harnessInstances";
import {
  ensureInlineContextReferences,
  formatInlineContextReference,
} from "@xcode/client-runtime/composer-editor/inline-context-references";
import {
  CheckpointId,
  CheckpointScopeId,
  ContextHandoffId,
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessThreadId,
  ThreadId,
  RunId,
} from "@xcode/contracts";
import * as Option from "effect/Option";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { AsyncResult, Atom } from "effect/reactivity";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadDetails } from "../state/threads";

import type { Thread } from "../types";
import { useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import {
  getAntigravitySendBlockReason,
  resolveComposerHarnessSelection,
  peekRememberedThreadTimeline,
  rememberReadyThreadTimeline,
  resetHeldThreadTimeline,
  resolveThreadSwitchTimeline,
  createLocalDispatchSnapshot,
  deriveLockedHarness,
  hasServerAcknowledgedLocalDispatch,
  waitForRevertedMessage,
} from "./ChatView.logic";

const environmentId = EnvironmentId.make("environment-local");
const projectId = ProjectId.make("project-1");
const threadId = ThreadId.make("thread-1");
const now = "2026-03-29T00:00:00.000Z";

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return makeThreadFixture({
    id: threadId,
    environmentId,
    projectId,
    title: "Thread",
    modelSelection: {
      instanceId: HarnessInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

const completedTurn = {
  runId: RunId.make("turn-1"),
  status: "completed" as const,
  requestedAt: now,
  startedAt: "2026-03-29T00:00:01.000Z",
  completedAt: "2026-03-29T00:00:10.000Z",
  assistantMessageId: null,
};

const readySession = {
  status: "completed" as const,
  harnessName: "codex",
  harnessInstanceId: HarnessInstanceId.make("codex"),
  activeRunId: null,
  lastError: null,
  updatedAt: "2026-03-29T00:00:10.000Z",
};

describe("hasServerAcknowledgedLocalDispatch", () => {
  it("acknowledges a settled newer background turn", () => {
    const localDispatch = createLocalDispatchSnapshot(
      makeThread({ latestRun: completedTurn, runtime: readySession }),
      { submissionIntent: "background" },
    );
    const newerTurn = {
      ...completedTurn,
      runId: RunId.make("turn-2"),
      requestedAt: "2026-03-29T00:01:00.000Z",
      startedAt: "2026-03-29T00:01:01.000Z",
      completedAt: "2026-03-29T00:01:30.000Z",
    };

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "ready",
        latestRun: newerTurn,
        runtime: { ...readySession, updatedAt: newerTurn.completedAt },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });

  it.each([
    ["queued", "message-queued", true],
    ["queued", "message-before-send", false],
    ["preparing", "message-queued", false],
  ] as const)("acknowledges %s with latest message %s: %s", (status, messageId, acknowledged) => {
    const localDispatch = createLocalDispatchSnapshot(
      makeThread({ latestRun: completedTurn, runtime: readySession }),
      { latestUserMessageId: MessageId.make("message-before-send") },
    );
    // The shell hides the silent compaction run, so its runtime reports the queued message's run.
    const queuedRun = {
      ...completedTurn,
      runId: RunId.make("turn-queued"),
      status: "queued" as const,
      requestedAt: "2026-03-29T00:01:00.000Z",
      startedAt: null,
      completedAt: null,
    };

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestRun: queuedRun,
        latestUserMessageId: MessageId.make(messageId),
        runtime: { ...readySession, status },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(acknowledged);
  });

  it("waits for the matching running turn before acknowledging", () => {
    const localDispatch = createLocalDispatchSnapshot(
      makeThread({ latestRun: completedTurn, runtime: readySession }),
    );
    const runningTurn = {
      ...completedTurn,
      runId: RunId.make("turn-2"),
      status: "running" as const,
      requestedAt: "2026-03-29T00:01:00.000Z",
      startedAt: "2026-03-29T00:01:01.000Z",
      completedAt: null,
    };

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestRun: runningTurn,
        runtime: {
          ...readySession,
          status: "running",
          activeRunId: RunId.make("turn-other"),
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(false);
    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestRun: runningTurn,
        runtime: {
          ...readySession,
          status: "running",
          activeRunId: runningTurn.runId,
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });

  it("acknowledges a steering message projected onto the current running run", () => {
    const runningRun = {
      ...completedTurn,
      status: "running" as const,
      completedAt: null,
    };
    const runningRuntime = {
      ...readySession,
      status: "running" as const,
      activeRunId: runningRun.runId,
    };
    const localDispatch = createLocalDispatchSnapshot(
      makeThread({ latestRun: runningRun, runtime: runningRuntime }),
      { latestUserMessageId: MessageId.make("message-before-steer") },
    );

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestRun: runningRun,
        latestUserMessageId: MessageId.make("message-steer"),
        runtime: runningRuntime,
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });
});

describe("resolveThreadSwitchTimeline", () => {
  afterEach(() => {
    resetHeldThreadTimeline();
  });

  const held = { threadKey: "env-1:thread-a", entries: ["a1", "a2"] };

  it("paints a remembered destination instead of the last-viewed thread", () => {
    rememberReadyThreadTimeline(held);
    rememberReadyThreadTimeline({ threadKey: "env-1:thread-b", entries: ["b1", "b2"] });
    expect(peekRememberedThreadTimeline<string[]>("env-1:thread-a")).toEqual(["a1", "a2"]);
    expect(
      resolveThreadSwitchTimeline({
        loading: true,
        activeThreadKey: "env-1:thread-a",
        nextEntries: [],
      }),
    ).toEqual(["a1", "a2"]);
  });
});

describe("resolveComposerHarnessSelection", () => {
  const catalogModels: ServerHarness["models"] = [
    {
      slug: "gemini-pro",
      name: "Gemini Pro",
      provider: "test",
      isCustom: false,
      capabilities: null,
    },
  ];

  function entry(driver: string, instanceId = driver, overrides: Partial<ServerHarness> = {}) {
    return deriveHarnessInstanceEntries([
      {
        driver: HarnessDriverKind.make(driver),
        instanceId: HarnessInstanceId.make(instanceId),
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: now,
        models: [],
        slashCommands: [],
        skills: [],
        ...overrides,
      },
    ])[0]!;
  }

  function importedThread(instanceId: HarnessInstanceId) {
    return makeThread({
      modelSelection: { instanceId, model: "default" },
      itemCount: 1,
    });
  }

  it.each([["claudeAgent", "claude_work"]])(
    "keeps imported %s history selectable through its custom instance",
    (driver, instanceId) => {
      const importedEntry = entry(driver, instanceId);
      const entries = [entry(driver === "codex" ? "claudeAgent" : "codex"), importedEntry];
      const thread = importedThread(importedEntry.instanceId);
      const lockedHarness = deriveLockedHarness({
        thread,
        selectedHarness: entries[0]!.instanceId,
        threadHarness: thread.modelSelection.instanceId,
        harnesses: entries.map((entry) => entry.snapshot),
      });

      expect(thread.runtime).toBeNull();
      expect(lockedHarness).toBe(driver);
      expect(
        resolveComposerHarnessSelection({
          entries,
          candidateInstanceIds: [thread.modelSelection.instanceId],
          lockedHarness,
          lockedInstanceId: thread.modelSelection.instanceId,
        }).selectedHarnessEntry?.instanceId,
      ).toBe(importedEntry.instanceId);
    },
  );

  it("keeps the session driver authoritative over instance and draft selections", () => {
    const selected = entry("claudeAgent", "claude_work");
    const sessionEntry = entry("ollama", "local_models");
    const thread = importedThread(selected.instanceId);

    expect(
      deriveLockedHarness({
        thread: {
          ...thread,
          runtime: {
            ...readySession,
            harnessName: sessionEntry.driverKind,
            harnessInstanceId: sessionEntry.instanceId,
          },
        },
        selectedHarness: selected.instanceId,
        threadHarness: thread.modelSelection.instanceId,
        harnesses: [selected.snapshot, sessionEntry.snapshot],
      }),
    ).toBe(sessionEntry.driverKind);
  });

  it("keeps a signed-out selection instead of silently switching providers", () => {
    const signedOutEntry = entry("antigravity", "google_work", {
      status: "error",
      auth: { status: "unauthenticated" },
      models: catalogModels,
    });
    const selection = resolveComposerHarnessSelection({
      entries: [entry("codex"), signedOutEntry],
      candidateInstanceIds: [signedOutEntry.instanceId],
      lockedHarness: null,
      lockedInstanceId: null,
    });

    expect(selection.selectedHarnessEntry?.instanceId).toBe(signedOutEntry.instanceId);
    expect(
      getAntigravitySendBlockReason(selection.selectedHarnessEntry?.snapshot, "gemini-pro"),
    ).toBe("Sign in to Antigravity in harness settings before sending.");
  });

  it("does not continue an existing Antigravity thread in another profile after deletion", () => {
    const missingInstanceId = HarnessInstanceId.make("google_work");
    const selection = resolveComposerHarnessSelection({
      entries: [entry("antigravity")],
      candidateInstanceIds: [missingInstanceId],
      lockedHarness: HarnessDriverKind.make("antigravity"),
      lockedInstanceId: missingInstanceId,
    });

    expect(selection.selectedHarnessEntry).toBeUndefined();
    expect(selection.unavailableHarnessInstanceId).toBe(missingInstanceId);
  });
});

describe("waitForRevertedMessage", () => {
  const threadRef = { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("t") };
  const messageId = MessageId.make("message-2");
  const requestId = CommandId.make("rollback-1");

  function projectionAtom() {
    const base = makeThreadProjectionFixture();
    const harnessThreadId = HarnessThreadId.make("harness-thread");
    const projection = {
      ...base,
      thread: { ...base.thread, activeHarnessThreadId: harnessThreadId },
      harnessThreads: [
        {
          id: harnessThreadId,
          driver: "codex",
          harnessInstanceId: base.thread.harnessInstanceId,
          harnessSessionId: HarnessSessionId.make("harness-session"),
          appThreadId: base.thread.id,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 4,
          handoffIds: [],
          forkedFrom: null,
          createdAt: base.updatedAt,
          updatedAt: base.updatedAt,
        },
      ],
      runs: [1, 2, 3, 4].map((ordinal) => ({
        id: RunId.make(`run-${ordinal}`),
        threadId: base.thread.id,
        ordinal,
        harnessInstanceId: base.thread.harnessInstanceId,
        modelSelection: base.thread.modelSelection,
        harnessThreadId,
        userMessageId: MessageId.make(`message-${ordinal}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: base.updatedAt,
        startedAt: base.updatedAt,
        completedAt: base.updatedAt,
        checkpointId: null,
        contextHandoffId: null,
      })),
      messages: [
        {
          id: messageId,
          threadId: base.thread.id,
          runId: RunId.make("run-2"),
          nodeId: null,
          role: "user",
          text: "second",
          attachments: [],
          streaming: false,
          createdAt: base.updatedAt,
          updatedAt: base.updatedAt,
        },
      ],
    } as unknown as ReturnType<typeof makeThreadProjectionFixture>;
    const state = Atom.make({ data: Option.some(projection) });
    vi.spyOn(environmentThreadDetails, "stateAtom").mockReturnValue(state as never);
    return { state, projection };
  }

  afterEach(() => vi.restoreAllMocks());

  it("restores the rewound message's context and reply beside the existing draft", async () => {
    const { state, projection } = projectionAtom();
    vi.spyOn(session, "readPreparedConnection").mockReturnValue({
      httpBaseUrl: "http://localhost",
    } as never);
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
    const thread = (id: string, title: string) =>
      threadContextRecord(
        { environmentId: threadRef.environmentId, threadId: ThreadId.make(id) },
        title,
      );
    const drafted = thread("drafted-thread", "Drafted thread");
    const mentioned = thread("referenced-thread", "Other thread");
    const machine = environmentContextRecord(EnvironmentId.make("env-2"), "Build box");
    const excerpt = terminalContextRecord({
      id: "excerpt",
      threadId: threadRef.threadId,
      createdAt: "2026-03-29T00:00:00.000Z",
      terminalId: "default",
      terminalLabel: "Terminal 1",
      lineStart: 2,
      lineEnd: 3,
      text: "build failed\nmissing dependency",
    });
    const review = reviewCommentContextRecord({
      id: "review",
      sectionId: "working-tree",
      sectionTitle: "Working tree",
      filePath: "notes.txt",
      startIndex: 1,
      endIndex: 1,
      rangeLabel: "L2",
      text: "Verify the release date.",
      diff: "+New release note",
    });
    const annotation = previewAnnotationContextRecord(
      previewAnnotationFromRecord({
        version: 1,
        kind: "preview-annotation",
        contextId: ComposerContextId.make("preview-annotation_button"),
        label: "Button",
        annotationId: "button",
        pageUrl: "http://localhost:3000/",
        pageTitle: "Home",
        comment: "Make this button blue",
        targetSummary: "",
        styleChanges: [],
      }),
      { screenshotContextId: "button" },
    );
    const screenshot = {
      type: "image" as const,
      id: ChatAttachmentId.make("screenshot"),
      name: "preview-annotation-button.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const reply = responseContextRecord({
      citation: {
        version: 1,
        environmentId: threadRef.environmentId,
        threadId: threadRef.threadId,
        messageId: MessageId.make("sent-reply"),
        text: "Earlier response",
        start: 0,
        end: 16,
        prefix: "",
        suffix: "",
      },
      itemId: TurnItemId.make("item:sent-reply"),
      subagents: [],
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new Uint8Array([1, 2, 3])));
    useComposerDraftStore.getState().addThreadContexts(threadRef, [drafted]);
    const draftPrompt = useComposerDraftStore.getState().getComposerDraft(threadRef)!.prompt;
    const sentPrompt = ensureInlineContextReferences("Review", [
      threadContextReference(mentioned),
      environmentContextReference(machine),
      { kind: "terminal", contextId: excerpt.contextId, label: excerpt.label },
      { kind: "review-comment", contextId: review.contextId, label: review.label },
      previewAnnotationContextReference(previewAnnotationFromRecord(annotation)),
    ]).trim();

    const result = await rewindToMessage({
      message: {
        id: messageId,
        role: "user",
        runId: projection.messages[0]!.runId,
        streaming: false,
        createdAt: "2026-03-29T00:00:10.000Z",
        updatedAt: "2026-03-29T00:00:10.000Z",
        text: `${formatInlineContextReference(responseContextReference(reply))} ${sentPrompt}`,
        attachments: [screenshot],
        context: {
          version: 1,
          records: [
            mentioned,
            machine,
            excerpt,
            review,
            annotation,
            attachmentContextRecord({
              attachment: screenshot,
              attachmentId: screenshot.id,
              contextId: annotation.screenshotContextId!,
            }),
            reply,
          ],
        },
      },
      environmentId: threadRef.environmentId,
      routeThreadRef: threadRef,
      threadId: threadRef.threadId,
      turnCount: 1,
      restoreFiles: false,
      checkpoint: undefined,
      draftTarget: threadRef,
      composerHasPendingAttachments: false,
      createAssetUrl: async () =>
        AsyncResult.success({ relativeUrl: "/api/assets/screenshot", expiresAt: 0 }),
      revertThreadCheckpoint: async () => {
        appAtomRegistry.set(state, {
          data: Option.some({
            ...projection,
            harnessThreads: projection.harnessThreads.map((harnessThread) => ({
              ...harnessThread,
              lastRunOrdinal: 1,
            })),
            runs: projection.runs.map((run) =>
              run.ordinal > 1 ? { ...run, status: "rolled_back" as const } : run,
            ),
          }),
        });
        return AsyncResult.success(undefined);
      },
    });

    const prompt = `${draftPrompt}\n\n${sentPrompt}`;
    expect(result).toEqual({ error: null, prompt });
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
      prompt,
      threadContexts: [drafted, mentioned],
      environmentContexts: [machine],
      terminalContexts: [{ id: "excerpt", terminalId: "default", text: excerpt.text }],
      reviewComments: [{ id: "review", filePath: "notes.txt", text: review.text }],
      previewAnnotations: [{ id: "button", comment: "Make this button blue" }],
      // The annotation finds its screenshot by this shared id.
      images: [{ id: "button", name: "preview-annotation-button.png" }],
      replyTo: reply,
    });
  });

  it("rejects with the projected reason when the rollback fails for good", async () => {
    const { state, projection } = projectionAtom();
    const waiting = waitForRevertedMessage(threadRef, 1, requestId, async () => {});
    await Promise.resolve();
    appAtomRegistry.set(state, {
      data: Option.some({
        ...projection,
        thread: {
          ...projection.thread,
          rollbackFailure: { requestId, message: "The provider could not roll back." },
        },
      }),
    });

    await expect(waiting).rejects.toThrow("The provider could not roll back.");
  });

  it.each([
    ["same", "streamed", 0],
    ["replacement", "streamed", 0],
    ["replacement", "refetched", 0],
    ["replacement", "streamed", 1],
  ] as const)(
    "waits for the retained rollback suffix when the edited message and run are paged out (%s provider, %s, ordinal %d)",
    async (harnessIdentity, projectionSource, turnCount) => {
      vi.useFakeTimers();
      const { state, projection } = projectionAtom();
      const latestRunId = RunId.make("latest-run-9");
      const latestRun = {
        ...projection.runs[3]!,
        id: latestRunId,
        ordinal: 9,
        userMessageId: MessageId.make("latest-message-9"),
        status: "cancelled" as const,
      };
      const bounded = {
        ...projection,
        messages: [],
        harnessThreads: projection.harnessThreads.map((thread) => ({
          ...thread,
          firstRunOrdinal: turnCount + 1,
          lastRunOrdinal: 9,
        })),
        runs: [
          {
            ...latestRun,
            id: RunId.make("old-rewound-run-3"),
            userMessageId: MessageId.make("old-rewound-message-3"),
            ordinal: 3,
            status: "rolled_back" as const,
          },
          latestRun,
        ],
      };
      const oldHarnessThread = bounded.harnessThreads[0]!;
      const completedHarnessThread = {
        ...oldHarnessThread,
        ...(harnessIdentity === "replacement"
          ? { id: HarnessThreadId.make("replacement-harness-thread"), firstRunOrdinal: null }
          : {}),
        lastRunOrdinal: turnCount || null,
      };
      appAtomRegistry.set(state, { data: Option.some(bounded) });
      let outcome = "pending";
      const waiting = waitForRevertedMessage(threadRef, turnCount, requestId, async () => {}).then(
        () => {
          outcome = "reverted";
        },
        (error: Error) => {
          outcome = error.message;
        },
      );

      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(outcome).toBe("pending");

        appAtomRegistry.set(state, {
          data: Option.some({
            ...bounded,
            thread: {
              ...bounded.thread,
              activeHarnessThreadId:
                projectionSource === "refetched" ? completedHarnessThread.id : oldHarnessThread.id,
            },
            harnessThreads:
              harnessIdentity === "replacement"
                ? [oldHarnessThread, completedHarnessThread]
                : [completedHarnessThread],
            runs: bounded.runs.map((run) =>
              run.id === latestRunId ? { ...run, status: "rolled_back" as const } : run,
            ),
          }),
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(outcome).toBe("reverted");
        await waiting;
      } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );
});

describe("planComposerTurn", () => {
  const base = {
    messageText: "hello",
    sendQueuesBehindSetup: false,
    isServerThread: false,
    activeMessageCount: 0,
    sendEnvMode: "worktree" as const,
    worktreePath: null,
    activeThreadBranch: "main",
    projectIsGitRepo: true,
    isScratchProject: false,
    resumeCompactionTokens: null,
    keepFullHistory: false,
    phase: "ready" as const,
    dispatchMode: "auto" as const,
    freshContext: false,
  };

  it("prepares a worktree from the selected branch on a new thread", () => {
    expect(planComposerTurn(base)).toMatchObject({
      missingWorktreeBaseBranch: false,
      baseBranchForWorktree: "main",
      shouldQueueBehindActiveRun: false,
    });
  });

  it("refuses a new worktree without a base branch", () => {
    expect(planComposerTurn({ ...base, activeThreadBranch: null })).toMatchObject({
      missingWorktreeBaseBranch: true,
      baseBranchForWorktree: null,
    });
    // A plain folder that tracks repositories has no branch of its own to start from.
    expect(
      planComposerTurn({ ...base, activeThreadBranch: null, projectIsGitRepo: false }),
    ).toMatchObject({ missingWorktreeBaseBranch: false, baseBranchForWorktree: "HEAD" });
    expect(
      planComposerTurn({ ...base, activeThreadBranch: null, projectIsGitRepo: undefined }),
    ).toMatchObject({ missingWorktreeBaseBranch: false, baseBranchForWorktree: undefined });
    expect(
      planComposerTurn({ ...base, activeThreadBranch: null, isScratchProject: true }),
    ).toMatchObject({
      missingWorktreeBaseBranch: false,
      baseBranchForWorktree: null,
    });
  });

  it("queues behind a compaction of a stale session, except for /compact itself", () => {
    const stale = { ...base, resumeCompactionTokens: 120_000 };
    for (const messageText of ["hello", "/compactfoo"]) {
      expect(planComposerTurn({ ...stale, messageText })).toMatchObject({
        compactBeforeSend: true,
        turnDispatchMode: "queue",
        shouldQueueBehindActiveRun: true,
      });
    }
    for (const messageText of ["/COMPACT", "/compact keep the API notes", "/compact\n  tests"]) {
      expect(planComposerTurn({ ...stale, messageText })).toMatchObject({
        compactBeforeSend: false,
        turnDispatchMode: "auto",
        shouldQueueBehindActiveRun: false,
      });
    }
  });

  it("queues behind a running turn only when asked to", () => {
    const running = {
      ...base,
      isServerThread: true,
      activeMessageCount: 3,
      phase: "running" as const,
    };
    expect(planComposerTurn({ ...running, dispatchMode: "queue" }).shouldQueueBehindActiveRun).toBe(
      true,
    );
    expect(
      planComposerTurn({ ...running, phase: "connecting", dispatchMode: "queue" })
        .shouldQueueBehindActiveRun,
    ).toBe(true);
    expect(planComposerTurn({ ...running, dispatchMode: "steer" })).toMatchObject({
      shouldQueueBehindActiveRun: false,
      baseBranchForWorktree: null,
    });
    expect(
      planComposerTurn({ ...running, sendQueuesBehindSetup: true, dispatchMode: "steer" }),
    ).toMatchObject({
      turnDispatchMode: "steer",
      shouldQueueBehindActiveRun: true,
    });
    // A fresh session cannot join the running turn, and a stale one is not compacted first.
    expect(
      planComposerTurn({
        ...running,
        dispatchMode: "steer",
        freshContext: true,
        resumeCompactionTokens: 120_000,
      }),
    ).toMatchObject({
      compactBeforeSend: false,
      turnDispatchMode: "queue",
      shouldQueueBehindActiveRun: true,
    });
  });
});

describe("hasThreadStartCheckpoint", () => {
  function projection(forkTargetThreadId: ThreadId | null) {
    const base = makeThreadProjectionFixture();
    const marker = (targetThreadId: ThreadId) => ({
      visibility: "synthetic",
      sourceThreadId: ThreadId.make("parent"),
      sourceItemId: TurnItemId.make(`turn-item:fork:${targetThreadId}`),
      item: { type: "fork", targetThreadId },
    });
    return {
      ...base,
      checkpoints: [
        {
          id: CheckpointId.make("start"),
          scopeId: CheckpointScopeId.make("root"),
          runId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          status: "ready",
        },
      ],
      visibleTurnItems: forkTargetThreadId === null ? [] : [marker(forkTargetThreadId)],
    } as unknown as ReturnType<typeof makeThreadProjectionFixture>;
  }

  it("treats the first local run as the thread start once this thread's fork marker is loaded", () => {
    const threadId = makeThreadProjectionFixture().thread.id;
    expect(hasThreadStartCheckpoint(projection(null), false)).toBe(true);
    expect(hasThreadStartCheckpoint(projection(threadId), true)).toBe(true);
    // Without our marker, or with only a parent's inherited marker, older local runs may be paged out.
    expect(hasThreadStartCheckpoint(projection(null), true)).toBe(false);
    expect(hasThreadStartCheckpoint(projection(ThreadId.make("parent")), true)).toBe(false);
    expect(hasThreadStartCheckpoint({ ...projection(threadId), checkpoints: [] }, true)).toBe(
      false,
    );
  });
});

describe("deriveAvailableRevertTurnCounts", () => {
  const harnessThreadId = HarnessThreadId.make("harness-thread");
  const otherHarnessThreadId = HarnessThreadId.make("other-harness-thread");

  function projection(input: { readonly harnessSessionId: HarnessSessionId | null }) {
    const base = makeThreadProjectionFixture();
    const run = (ordinal: number) => ({
      id: RunId.make(`run-${ordinal}`),
      ordinal,
      activeAttemptId: `attempt-${ordinal}`,
    });
    const turn = (ordinal: number, attempt: number, threadId: HarnessThreadId) => ({
      id: `turn-${attempt}-${ordinal}`,
      runAttemptId: `attempt-${attempt}`,
      ordinal,
      harnessThreadId: threadId,
    });
    return {
      ...base,
      thread: { ...base.thread, activeHarnessThreadId: harnessThreadId },
      harnessThreads: [
        {
          id: harnessThreadId,
          harnessInstanceId: base.thread.modelSelection.instanceId,
          harnessSessionId: input.harnessSessionId,
        },
      ],
      runs: [run(1), run(2), run(3)],
      checkpoints: [1, 2, 3].map((ordinal) => ({
        runId: run(ordinal).id,
        appRunOrdinal: ordinal,
        status: "ready",
      })),
      attempts: [1, 2, 3].map((ordinal) => ({ id: `attempt-${ordinal}`, harnessTurnId: null })),
      // Run 2's latest turn moved to another provider thread, so its checkpoint cannot restore
      // this conversation.
      harnessTurns: [
        turn(1, 1, harnessThreadId),
        turn(1, 2, harnessThreadId),
        turn(2, 2, otherHarnessThreadId),
        turn(1, 3, harnessThreadId),
      ],
    } as unknown as ReturnType<typeof makeThreadProjectionFixture>;
  }

  it.each([
    [false, "inline"],
    [true, "inline"],
    [true, "injected"],
  ] as const)(
    "offers conversation-only edit after the failed source run (delivered=%s, handoff=%s)",
    (delivered, handoffDelivery) => {
      const base = projection({ harnessSessionId: HarnessSessionId.make("session") });
      const [a, b, c] = [base.runs[0]!, base.runs[1]!, base.runs[2]!];
      const handoffId = ContextHandoffId.make("handoff");
      const state: typeof base = {
        ...base,
        harnessThreads: base.harnessThreads.map((pt) => ({ ...pt, firstRunOrdinal: 2 })),
        runs: [
          { ...a, status: "failed", checkpointId: null, harnessThreadId: otherHarnessThreadId },
          { ...b, status: "completed", contextHandoffId: handoffId },
          { ...c, status: "completed" },
        ],
        harnessTurns: base.harnessTurns
          .filter(
            (turn) =>
              turn.runAttemptId !== b.activeAttemptId || turn.harnessThreadId === harnessThreadId,
          )
          .flatMap((turn) =>
            turn.runAttemptId === a.activeAttemptId
              ? delivered
                ? [{ ...turn, harnessThreadId: otherHarnessThreadId }]
                : []
              : [turn],
          ),
        checkpoints: [
          {
            ...base.checkpoints[0]!,
            id: CheckpointId.make("before-b"),
            scopeId: CheckpointScopeId.make("root"),
            runId: null,
            ordinalWithinScope: 1,
            appRunOrdinal: null,
            status: "ready",
            conversationOnly: true,
          },
          ...base.checkpoints.slice(1),
        ],
        contextHandoffs: [
          {
            id: handoffId,
            threadId: base.thread.id,
            createdAt: base.updatedAt,
            updatedAt: base.updatedAt,
            createdByHarnessInstanceId: null,
            summaryMessageId: null,
            summaryText: "",
            targetRunId: b.id,
            toHarnessThreadId: harnessThreadId,
            fromHarnessThreadIds: [otherHarnessThreadId],
            coveredRunOrdinals: { from: 1, to: 1 },
            strategy: "full_thread_summary",
            status: "ready",
            delivery: { nativeThreadId: "native", status: handoffDelivery, itemIds: [] },
          },
        ],
      };
      const targets = deriveRevertTurnCountByUserMessageId({
        timelineEntries: state.runs.map((run) => {
          const id = MessageId.make(run.id);
          return {
            kind: "message",
            id,
            createdAt: now,
            message: {
              id,
              role: "user",
              runId: run.id,
              inputIntent: "turn_start",
              text: run.id,
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          };
        }),
        checkpoints: [],
        availableRevertTurnCounts: deriveAvailableRevertTurnCounts(state),
        threadStartCheckpointAvailable: true,
      });
      // Only an inline handoff can be resent after the server rewinds the provider conversation.
      expect(targets.get(MessageId.make(b.id))).toBe(handoffDelivery === "inline" ? 1 : undefined);
      expect(targets.get(MessageId.make(c.id))).toBe(2);
      const checkpoint = findRevertCheckpoint(state, 1);
      expect(checkpoint?.id).toBe("before-b");
      expect(
        rewindFileRestore({
          projection: state,
          checkpoint,
          taskFolder: { projectIsWorktree: false },
        }),
      ).toBeNull();
    },
  );

  it("offers the thread start and runs whose latest turn is on the active provider thread", () => {
    const available = deriveAvailableRevertTurnCounts(
      projection({ harnessSessionId: HarnessSessionId.make("session") }),
    );
    expect([...available.values()].toSorted()).toEqual([0, 1, 3]);
  });
});

describe("nextCompactLauncherThreadKey", () => {
  type Step = {
    readonly threadKey: string;
    readonly narrow?: boolean;
    readonly panelOpen?: boolean;
    readonly surfaceShown?: boolean;
  };
  const run = (start: string | null, steps: ReadonlyArray<Step>) => {
    let current = start;
    return steps.map((step) => {
      current = nextCompactLauncherThreadKey({
        current,
        narrow: true,
        panelOpen: true,
        surfaceShown: false,
        ...step,
      });
      return current;
    });
  };

  it.each([
    ["the user opens the overlay", "t1", [{ threadKey: "t1" }], ["t1"]],
    ["a saved open panel loads on a narrow layout", null, [{ threadKey: "t1" }], [null]],
    [
      "the window widens and narrows again",
      "t1",
      [{ threadKey: "t1" }, { threadKey: "t1", narrow: false }, { threadKey: "t1" }],
      ["t1", null, null],
    ],
    [
      "a surface shows in the sheet, then its last tab closes",
      null,
      [{ threadKey: "t1", surfaceShown: true }, { threadKey: "t1" }],
      ["t1", "t1"],
    ],
    [
      "a maximized surface's last tab closes",
      "t1",
      [{ threadKey: "t1", surfaceShown: true }, { threadKey: "t1" }],
      ["t1", "t1"],
    ],
    [
      "the user switches away and back",
      "t1",
      [{ threadKey: "t2" }, { threadKey: "t1" }],
      [null, null],
    ],
    [
      "the panel closes",
      "t1",
      [{ threadKey: "t1", panelOpen: false }, { threadKey: "t1" }],
      [null, null],
    ],
  ] as const)("when %s", (_name, start, steps, expected) => {
    expect(run(start, steps)).toEqual(expected);
  });
});

describe("resolveThreadErrorBanner", () => {
  const base = {
    isServerThread: true,
    localServerError: null,
    localDraftError: null,
    runtimeError: null,
    runtimeErrorSource: null,
  };

  it.each([
    {
      name: "server runtime error",
      input: { ...base, runtimeError: "Turn failed", runtimeErrorSource: "item-1" },
      expected: {
        threadError: "Turn failed",
        sessionDismissal: { error: "Turn failed", source: "item-1" },
      },
    },
    {
      name: "draft error",
      input: {
        ...base,
        isServerThread: false,
        localDraftError: "Worktree failed",
        runtimeError: "Turn failed",
      },
      expected: { threadError: "Worktree failed", sessionDismissal: null },
    },
  ])("$name", ({ input, expected }) => {
    expect(resolveThreadErrorBanner(input)).toEqual(expected);
  });
});

describe("snapshotComposerSend", () => {
  const contents = (prompt: string) => ({
    prompt,
    images: [],
    files: [],
    terminalContexts: [],
    sendableTerminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    pluginReferences: [],
    replyTo: null,
  });

  it("keeps the first line's indentation when sending a multi-line message or restoring a reply", () => {
    const fragment = '    if ready:\n        print("go")';
    expect(snapshotComposerSend(contents(`\n  \n${fragment}\n\n`)).messageText).toBe(fragment);
    expect(snapshotComposerSend(contents("  one line  ")).messageText).toBe("one line");

    const responseText = "Show me the body of the function.";
    const replyTo = responseContextRecord({
      citation: {
        version: 1,
        environmentId: EnvironmentId.make("local"),
        threadId: ThreadId.make("thread:reply"),
        messageId: MessageId.make("message:response"),
        text: responseText,
        start: 0,
        end: responseText.length,
        prefix: "",
        suffix: "",
      },
      itemId: TurnItemId.make("item:response"),
      subagents: [],
    });
    const reference = formatInlineContextReference(responseContextReference(replyTo));
    const snapshot = snapshotComposerSend({ ...contents(`${reference} ${fragment}`), replyTo });
    expect(snapshot.draftText).toBe(fragment);
  });
});

describe("resolveProactiveSubagentsOfferRevision", () => {
  it("refreshes revision only when a new active subagent spawns while closed", () => {
    const base = {
      panelIsOpen: false,
      observedUserActionRevision: 1,
      currentUserActionRevision: 2,
    };
    expect(
      resolveProactiveSubagentsOfferRevision({
        ...base,
        previousSubagentsKey: undefined,
        nextSubagentsKey: "a1",
        activeSubagentsKey: "a1",
      }),
    ).toBe(1);
    expect(
      resolveProactiveSubagentsOfferRevision({
        ...base,
        previousSubagentsKey: "a1,a2",
        nextSubagentsKey: "a1,a2,thread:g1",
        activeSubagentsKey: "a1",
      }),
    ).toBe(1);
    expect(
      resolveProactiveSubagentsOfferRevision({
        ...base,
        panelIsOpen: true,
        previousSubagentsKey: "a1",
        nextSubagentsKey: "a1,a2",
        activeSubagentsKey: "a1,a2",
      }),
    ).toBe(1);
    expect(
      resolveProactiveSubagentsOfferRevision({
        ...base,
        previousSubagentsKey: "a1",
        nextSubagentsKey: "a1,a2",
        activeSubagentsKey: "a1,a2",
      }),
    ).toBe(2);
  });
});

describe("resolveProactiveTurnDiffRevision", () => {
  const turn = RunId.make("turn-1");

  it.each([
    {
      name: "opens with the deferred revision once the checkpoint lands",
      deferral: { turnId: turn, revision: 1 },
      completedTurnId: turn,
      diffAction: "open",
      expected: { revision: 1, deferral: undefined },
    },
    {
      name: "starts the next turn from the current revision",
      deferral: { turnId: turn, revision: 1 },
      completedTurnId: RunId.make("turn-2"),
      diffAction: "open",
      expected: { revision: 2, deferral: undefined },
    },
  ] as const)("$name", ({ deferral, completedTurnId, diffAction, expected }) => {
    expect(
      resolveProactiveTurnDiffRevision({
        deferral,
        completedTurnId,
        diffAction,
        userActionRevision: 2,
      }),
    ).toEqual(expected);
  });
});

describe("deriveProactiveSubagentsKey", () => {
  it("excludes workflow member threads and idle descendants while tracking active nested children", () => {
    const workflowId = NodeId.make("wf-1");
    const memberId = ThreadId.make("member-1");
    expect(
      deriveProactiveSubagentsKey({
        subagents: [
          {
            id: workflowId,
            childThreadId: null,
            status: "running",
            workflow: {
              name: "Review",
              phases: [],
              agents: [{ index: 0, label: "Auditor", state: "running", childThreadId: memberId }],
            },
          },
        ],
        childSubagentShells: [
          { id: memberId, status: "running", activityRunStatus: "running" },
          { id: ThreadId.make("grandchild-idle"), status: "completed", activityRunStatus: null },
        ],
      }),
    ).toEqual({ key: "wf-1", activeKey: "wf-1" });
    expect(
      deriveProactiveSubagentsKey({
        subagents: [
          { id: workflowId, childThreadId: null, status: "running", workflow: undefined },
        ],
        childSubagentShells: [
          {
            id: ThreadId.make("grandchild-active"),
            status: "running",
            activityRunStatus: "running",
          },
        ],
      }),
    ).toEqual({ key: "thread:grandchild-active,wf-1", activeKey: "thread:grandchild-active,wf-1" });
  });

  it("groups follow-ups with their child's spawn record so they do not look like new subagents", () => {
    const childThreadId = ThreadId.make("child-1");
    const remoteChild = {
      environmentId: EnvironmentId.make("env-remote"),
      threadId: ThreadId.make("remote-thread"),
      label: "Remote",
    };
    const spawned = deriveProactiveSubagentsKey({
      subagents: [
        { id: NodeId.make("task-1"), childThreadId, status: "completed", workflow: undefined },
        {
          id: NodeId.make("remote-1"),
          childThreadId: null,
          remoteChild,
          status: "completed",
          workflow: undefined,
        },
      ],
      childSubagentShells: [],
    });
    const followedUp = deriveProactiveSubagentsKey({
      subagents: [
        { id: NodeId.make("task-1"), childThreadId, status: "completed", workflow: undefined },
        { id: NodeId.make("task-2"), childThreadId, status: "running", workflow: undefined },
        {
          id: NodeId.make("remote-1"),
          childThreadId: null,
          remoteChild,
          status: "completed",
          workflow: undefined,
        },
        {
          id: NodeId.make("remote-2"),
          childThreadId: null,
          remoteChild,
          status: "completed",
          workflow: undefined,
        },
      ],
      childSubagentShells: [],
    });
    expect(spawned.key).toBe("remote-1|remote:env-remote:remote-thread,task-1|thread:child-1");
    expect(followedUp).toEqual({
      key: "remote-1|remote-2|remote:env-remote:remote-thread,task-1|task-2|thread:child-1",
      activeKey: "task-1|task-2|thread:child-1",
    });
  });
});

describe("reconcileProjectedSubagent", () => {
  const settledAgent = {
    id: "agent-1",
    title: "Metrics Reviewer",
    model: "gemini-4-neon",
    status: "completed" as const,
    progress: null,
    result: "All metrics verified",
    error: null,
    startedAt: "2026-03-29T00:00:01.000Z",
    completedAt: "2026-03-29T00:00:10.000Z",
    updatedAt: "2026-03-29T00:00:10.000Z",
  };
  it("keeps same-run results and reconciles queued follow-up runs", () => {
    expect(
      reconcileProjectedSubagent(settledAgent, {
        status: "completed",
        latestRunRequestedAt: DateTime.makeUnsafe("2026-03-29T00:00:00.000Z"),
        latestRunStartedAt: DateTime.makeUnsafe("2026-03-29T00:00:01.000Z"),
        latestRunCompletedAt: DateTime.makeUnsafe("2026-03-29T00:00:10.500Z"),
      }),
    ).toBe(settledAgent);
    const reconciled = reconcileProjectedSubagent(settledAgent, {
      status: "completed",
      latestRunRequestedAt: DateTime.makeUnsafe("2026-03-29T00:00:09.000Z"),
      latestRunStartedAt: DateTime.makeUnsafe("2026-03-29T00:00:12.000Z"),
      latestRunCompletedAt: DateTime.makeUnsafe("2026-03-29T00:00:20.000Z"),
    });
    expect(reconciled?.startedAt).toBe("2026-03-29T00:00:12.000Z");
    expect(reconciled?.completedAt).toBe("2026-03-29T00:00:20.000Z");
    expect(reconciled?.result).toBeNull();
  });
});
