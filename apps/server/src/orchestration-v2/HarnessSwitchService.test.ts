import { assert, it } from "@effect/vitest";
import {
  HarnessDriverKind,
  HarnessInstanceId,
  HarnessSessionId,
  HarnessThreadId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@xcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as HarnessAdapterRegistry from "./HarnessAdapterRegistry.ts";
import { acpSelectionTransition } from "@xcode/harness-core/server/selectionTransition";
import * as HarnessSwitch from "./HarnessSwitchService.ts";
import type * as HarnessAdapter from "@xcode/harness-core/server/HarnessAdapter";
import { CodexHarnessCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const driver = HarnessDriverKind.make("codex");
const currentInstanceId = HarnessInstanceId.make("codex_primary");
const currentSessionId = HarnessSessionId.make("session_primary");
const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const capabilitiesWithoutModelSwitch = {
  ...CodexHarnessCapabilities,
  sessions: {
    ...CodexHarnessCapabilities.sessions,
    supportsModelSwitchInSession: false,
  },
};

function projection(): OrchestrationV2ThreadProjection {
  return {
    thread: {
      id: ThreadId.make("thread_switch_service"),
      modelSelection: { instanceId: currentInstanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      worktreePath: "/repo",
    },
    harnessSessions: [
      {
        id: currentSessionId,
        harnessInstanceId: currentInstanceId,
        status: "ready",
        cwd: "/repo",
        capabilities: capabilitiesWithoutModelSwitch,
        updatedAt: now,
      },
    ],
    harnessThreads: [],
  } as unknown as OrchestrationV2ThreadProjection;
}

function deadSessionRecord(
  id: string,
  status: "stopped" | "error",
  updatedAt: DateTime.Utc = DateTime.add(now, { seconds: 1 }),
) {
  return {
    ...projection().harnessSessions[0]!,
    id: HarnessSessionId.make(id),
    status,
    updatedAt,
  };
}

function layerTest(
  metadata: Readonly<Record<string, { continuationKey: string }>>,
  planSelectionTransition: HarnessAdapter.HarnessAdapter["Service"]["planSelectionTransition"] = () =>
    Effect.succeed({ type: "restart_session" }),
) {
  const adapter = (instanceId: HarnessInstanceId): HarnessAdapter.HarnessAdapter["Service"] => ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilitiesWithoutModelSwitch),
    planSelectionTransition,
    openSession: () => Effect.die("HarnessSwitchService tests do not open sessions."),
  });
  const adapters = Object.keys(metadata).map((id) => adapter(HarnessInstanceId.make(id)));
  const continuationKeys = Object.fromEntries(
    Object.entries(metadata).map(([id, value]) => [id, value.continuationKey]),
  );
  return HarnessSwitch.layer.pipe(
    Layer.provide(HarnessAdapterRegistry.layerFromAdapters(adapters, { continuationKeys })),
  );
}

it.effect("releases the newest live session, not the newest record overall", () =>
  Effect.gen(function* () {
    const service = yield* HarnessSwitch.HarnessSwitchServiceV2;
    const thread = projection();
    const newerLiveSessionId = HarnessSessionId.make("session_newer_live");
    const result = yield* service.plan({
      projection: {
        ...thread,
        harnessSessions: [
          ...thread.harnessSessions,
          {
            ...thread.harnessSessions[0]!,
            id: newerLiveSessionId,
            updatedAt: DateTime.add(now, { seconds: 1 }),
          },
          deadSessionRecord("dead_session", "stopped", DateTime.add(now, { seconds: 2 })),
        ],
      },
      targetModelSelection: { instanceId: currentInstanceId, model: "gpt-5.2-codex" },
    });
    assert.equal(result.transition.type, "restart_and_resume");
    assert.deepEqual(result.releaseHarnessSessionIds, [newerLiveSessionId]);
  }).pipe(
    Effect.provide(
      layerTest({ [currentInstanceId]: { continuationKey: "codex:account:primary" } }),
    ),
  ),
);

function deadNativeThreadProjection(
  status: "stopped" | "error",
  capabilities = capabilitiesWithoutModelSwitch,
): OrchestrationV2ThreadProjection {
  const thread = projection();
  return {
    ...thread,
    thread: {
      ...thread.thread,
      activeHarnessThreadId: HarnessThreadId.make("harness-thread:native"),
    },
    harnessSessions: [{ ...deadSessionRecord("dead_session", status), capabilities }],
    harnessThreads: [
      {
        id: HarnessThreadId.make("harness-thread:native"),
        driver,
        harnessInstanceId: currentInstanceId,
        harnessSessionId: HarnessSessionId.make("dead_session"),
        appThreadId: thread.thread.id,
        ownerNodeId: null,
        nativeThreadRef: {
          driver,
          nativeId: "native-thread:abc",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
  } as OrchestrationV2ThreadProjection;
}

it.effect("rejects a model change the dead record never negotiated support for", () =>
  Effect.gen(function* () {
    const service = yield* HarnessSwitch.HarnessSwitchServiceV2;
    const result = yield* service
      .plan({
        projection: deadNativeThreadProjection("stopped"),
        targetModelSelection: { instanceId: currentInstanceId, model: "gpt-5.2-codex" },
      })
      .pipe(Effect.flip);
    assert.instanceOf(result, HarnessSwitch.HarnessSwitchPlanError);
  }).pipe(
    Effect.provide(
      layerTest({ [currentInstanceId]: { continuationKey: "codex:account:primary" } }, (input) =>
        Effect.succeed(acpSelectionTransition(input)),
      ),
    ),
  ),
);

it.effect(
  "applies a next-turn selection change when a shared session's cwd is another thread's",
  () =>
    Effect.gen(function* () {
      const service = yield* HarnessSwitch.HarnessSwitchServiceV2;
      const thread = projection();
      const result = yield* service.plan({
        projection: {
          ...thread,
          harnessSessions: [{ ...thread.harnessSessions[0]!, cwd: "/other-thread-worktree" }],
        },
        targetModelSelection: {
          instanceId: currentInstanceId,
          model: "gpt-5.1-codex",
          options: [{ id: "fastMode", value: true }],
        },
      });
      assert.equal(result.transition.type, "switch_model_in_session");
      assert.deepEqual(result.releaseHarnessSessionIds, []);
    }).pipe(
      Effect.provide(
        layerTest({ [currentInstanceId]: { continuationKey: "codex:account:primary" } }, () =>
          Effect.succeed({ type: "apply_on_next_turn" }),
        ),
      ),
    ),
);
