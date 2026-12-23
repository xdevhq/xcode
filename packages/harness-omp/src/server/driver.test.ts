import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Host from "@xcode/harness-testing/TestHarnessHost";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Ids from "@xcode/harness-core/server/IdAllocator";
import * as Catalogs from "@xcode/harness-core/server/McpHarnessSessions";
import * as SecretInputs from "@xcode/harness-core/server/HarnessSecretInputs";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { HarnessInstanceId } from "@xcode/contracts";
import { OmpDriver } from "./driver.ts";
it.effect("default disabled provider snapshots and refreshes never launch native work", () =>
  Effect.gen(function* () {
    const config = OmpDriver.defaultConfig();
    expect(config.enabled).toBe(false);
    let launches = 0;
    const instance = yield* OmpDriver.create({
      instanceId: HarnessInstanceId.make("omp-test"),
      displayName: undefined,
      environment: [],
      enabled: false,
      config,
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.sync(() => {
            launches++;
            throw new Error("Disabled provider spawned");
          }),
        ),
      ),
    );
    expect(yield* instance.snapshot.getSnapshot).toMatchObject({
      enabled: false,
      status: "disabled",
      models: [],
    });
    expect(yield* instance.snapshot.refresh).toMatchObject({ status: "disabled" });
    expect(yield* instance.snapshotForCwd!("/workspace")).toMatchObject({
      status: "disabled",
      slashCommandsPending: false,
    });
    expect(launches).toBe(0);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layerSecureRandom,
        Ids.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
        Catalogs.layer,
        SecretInputs.layer,
        Host.layer().pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
  ),
);
