import { EnvironmentId } from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";

const environmentId = EnvironmentId.make("environment:test");

export const layerServerEnvironment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
  getEnvironmentId: Effect.succeed(environmentId),
  getDescriptor: Effect.succeed({
    environmentId,
    label: "Test",
    platform: { os: "linux" as const, arch: "x64" as const },
    serverVersion: "0.0.0",
    capabilities: { repositoryIdentity: false },
  }),
});
