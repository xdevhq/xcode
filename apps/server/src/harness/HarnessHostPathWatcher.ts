import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as HarnessRegistry from "./HarnessRegistry.ts";

/** The desktop's shell PATH can arrive after drivers were built and checked against a bare one. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const receiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
    const harnesses = yield* HarnessRegistry.HarnessRegistry;
    yield* receiver.pathChanges.pipe(
      Stream.runForEach(() => harnesses.rebuildMissingAndRefresh),
      Effect.forkScoped,
    );
  }),
);
