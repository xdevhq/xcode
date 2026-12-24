import {
  sendExternalNotification,
  type ExternalNotificationError,
} from "@xcode/external-notifications/webhook";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as GuardedNotificationHttp from "./GuardedNotificationHttp.ts";

export class ExternalNotificationTransport extends Context.Service<
  ExternalNotificationTransport,
  {
    readonly send: (
      destination: Parameters<typeof sendExternalNotification>[0],
      event: Parameters<typeof sendExternalNotification>[1],
    ) => Effect.Effect<void, ExternalNotificationError>;
  }
>()("xcode/notifications/ExternalNotificationTransport") {}

export const layer = Layer.effect(
  ExternalNotificationTransport,
  Effect.gen(function* () {
    const transport = yield* GuardedNotificationHttp.GuardedNotificationHttp;
    return ExternalNotificationTransport.of({
      send: Effect.fn("ExternalNotificationTransport.send")(function* (
        destination: Parameters<typeof sendExternalNotification>[0],
        event: Parameters<typeof sendExternalNotification>[1],
      ) {
        return yield* transport.use((client, requestStarted) =>
          sendExternalNotification(destination, event, requestStarted).pipe(
            Effect.provideService(HttpClient.HttpClient, client),
          ),
        );
      }),
    });
  }),
).pipe(Layer.provide(GuardedNotificationHttp.layer));
