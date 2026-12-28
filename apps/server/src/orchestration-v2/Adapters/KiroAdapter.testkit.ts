import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { HarnessInstanceId } from "@xcode/contracts";
import { KiroSettings } from "@xcode/harness-kiro/settings";
import { resolveSelfInvocation } from "@xcode/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as TestHarnessHost from "@xcode/harness-testing/TestHarnessHost";
import * as IdAllocator from "@xcode/harness-core/server/IdAllocator";
import * as HarnessAdapterRegistry from "../HarnessAdapterRegistry.ts";
import type { HarnessReplayGate } from "@xcode/harness-testing/replayGate";
import type { OrchestratorV2HarnessReplayHarness } from "../../../testkit/HarnessReplayHarness.ts";
import {
  type AcpReplayTranscript,
  AcpReplayTranscriptDecodeError,
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
} from "./AcpAdapter.testkit.ts";
import { KIRO_HARNESS, makeKiroAdapter } from "@xcode/harness-kiro/testing";

const KIRO_REPLAY_SETTINGS = Schema.decodeSync(KiroSettings)({ enabled: true });

function layerKiroHarnessAdapterRegistryReplay(
  transcript: AcpReplayTranscript,
  options: { readonly replayGate?: HarnessReplayGate } = {},
) {
  const layerHost = TestHarnessHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  return HarnessAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const replayDir = yield* fileSystem
        .makeTempDirectoryScoped({
          prefix: `xcode-orchestration-v2-kiro-replay-${transcript.scenario}-`,
        })
        .pipe(Effect.orDie);
      const statusPath = path.join(replayDir, "status.json");
      const scriptPath = yield* path
        .fromFileUrl(new URL("../../../scripts/acp-replay-agent.ts", import.meta.url))
        .pipe(Effect.orDie);
      const adapter = yield* makeKiroAdapter({
        instanceId: HarnessInstanceId.make("kiro"),
        settings: KIRO_REPLAY_SETTINGS,
        environment: {},
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: makeAcpReplayRuntime({
          transcript,
          statusPath,
          scriptPath,
          childProcessSpawner,
          fileSystem,
          ...(options.replayGate === undefined ? {} : { replayGate: options.replayGate }),
        }),
        assertComplete: makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript),
      });
      return [adapter];
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(layerHost, IdAllocator.layer).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    // Held inbound lines must not outlive the scenario and wedge teardown.
    Layer.merge(
      Layer.effectDiscard(
        Effect.addFinalizer(() => Effect.sync(() => options.replayGate?.releaseAll())),
      ),
    ),
  );
}

export const KiroOrchestratorReplayHarness: OrchestratorV2HarnessReplayHarness<
  AcpReplayTranscript,
  AcpReplayTranscriptDecodeError
> = {
  driver: KIRO_HARNESS,
  decodeTranscript: (transcript) => decodeAcpReplayTranscript(transcript, KIRO_HARNESS),
  makeHarnessAdapterRegistryLayer: layerKiroHarnessAdapterRegistryReplay,
};
