import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ClaudeAdapterSupport from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import * as CodexAdapterSupport from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as HarnessProcesses from "../process/harnessProcesses.ts";
import type * as CursorAgentSdk from "@xcode/harness-cursor/server/CursorAgentSdk";
import * as CursorAgentSdkProcessRunner from "@xcode/harness-cursor/server/CursorAgentSdkProcessRunner";
import * as CursorSdk from "@xcode/harness-cursor/server/CursorSdk";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as HarnessContinuationRequests from "@xcode/harness-core/server/HarnessContinuationRequests";
import * as HostProcess from "@xcode/shared/HostProcess";

export type HarnessOrchestrationAdapterInfrastructure =
  | ClaudeAdapterSupport.ClaudeAgentSdkQueryRunner
  | CodexAdapterSupport.CodexAppServerClientFactory
  | CursorAgentSdk.CursorAgentSdkRunner
  | CursorSdk.CursorSdk
  | IdAllocator.IdAllocatorV2;

// Subagent threads created before short ids keep their stored id when an adapter resumes them.
export const layerIdAllocator = Layer.unwrap(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly threadId: string }>`
      SELECT thread_id AS "threadId" FROM orchestration_v2_projection_threads
      WHERE thread_id LIKE 'thread:provider:%'
    `.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("orchestration-v2.legacy-subagent-thread-ids-unavailable", {
          cause,
        }).pipe(Effect.as([])),
      ),
    );
    return IdAllocator.layerWithLegacySubagentThreads(new Set(rows.map((row) => row.threadId)));
  }),
);

const resolveCursorWorkerLaunch = Effect.gen(function* () {
  const path = yield* Path.Path;
  const command = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const harnessProcesses = yield* HarnessProcesses.HarnessProcesses;
  // In a bundle import.meta.url is bin.mjs; development and tests use this source module.
  const entry = yield* path
    .fromFileUrl(
      new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
    )
    .pipe(Effect.orDie);
  return {
    command,
    args: [...(isExecutable ? [] : [entry]), "__cursor-sdk-worker"],
    ...(harnessProcesses.register === undefined
      ? {}
      : { registerProcess: harnessProcesses.register }),
  };
});

/** Reuse the continuation worker's exact layer reference so memoization shares one queue. */
export const layer = Layer.mergeAll(
  ClaudeAdapterSupport.layerQueryRunner,
  CodexAdapterSupport.layerAppServerClientFactory,
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return CursorAgentSdkProcessRunner.layer(
        resolveCursorWorkerLaunch.pipe(Effect.provideService(Path.Path, path)),
      );
    }),
  ),
  CursorSdk.layer,
  layerIdAllocator,
  HarnessContinuationRequests.layer,
);
