import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AcpRegistrySettings } from "@xcode/harness-acp-registry/settings";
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
import type { OrchestratorV2HarnessReplayHarness } from "../testkit/HarnessReplayHarness.ts";
import {
  type AcpReplayTranscript,
  AcpReplayTranscriptDecodeError,
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
} from "./AcpAdapterV2.testkit.ts";
import {
  ACP_REGISTRY_DEFAULT_INSTANCE_ID,
  ACP_REGISTRY_HARNESS,
  makeAcpRegistryAdapterV2,
} from "@xcode/harness-acp-registry/testing";
import * as AcpRegistrySupport from "@xcode/harness-acp-registry/server/AcpRegistrySupport";

const REPLAY_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  agentId: "replay-agent",
  authMethodId: "replay",
});

function layerAcpRegistryHarnessAdapterRegistryReplay(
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
      const replayGate = options.replayGate;
      const replayDir = yield* fileSystem
        .makeTempDirectoryScoped({
          prefix: `xcode-orchestration-v2-acp-registry-replay-${transcript.scenario}-`,
        })
        .pipe(Effect.orDie);
      const statusPath = path.join(replayDir, "status.json");
      const scriptPath = yield* path
        .fromFileUrl(new URL("../../../scripts/acp-replay-agent.ts", import.meta.url))
        .pipe(Effect.orDie);
      const adapter = yield* makeAcpRegistryAdapterV2({
        instanceId: ACP_REGISTRY_DEFAULT_INSTANCE_ID,
        settings: REPLAY_SETTINGS,
        environment: {},
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: makeAcpReplayRuntime({
          transcript,
          statusPath,
          scriptPath,
          childProcessSpawner,
          fileSystem,
          ...(replayGate === undefined ? {} : { replayGate }),
        }),
        assertComplete: makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript),
      });
      return [adapter];
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerHost,
        NodeServices.layer,
        NodeCrypto.layer,
        IdAllocator.layer,
        Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
          resolve: () => Effect.die("ACP registry resolver must not run during replay"),
        }),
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

export const AcpRegistryOrchestratorReplayHarness: OrchestratorV2HarnessReplayHarness<
  AcpReplayTranscript,
  AcpReplayTranscriptDecodeError
> = {
  driver: ACP_REGISTRY_HARNESS,
  decodeTranscript: (transcript) =>
    decodeAcpReplayTranscript(transcript, ACP_REGISTRY_HARNESS, {
      retargetHarness: true,
    }),
  makeHarnessAdapterRegistryLayer: layerAcpRegistryHarnessAdapterRegistryReplay,
};
