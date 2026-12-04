import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Console from "effect/Console";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Flag from "effect/cli/Flag";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";

import * as WriterRegistry from "../src/WriterRegistry.ts";

const decodeTaskCache = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ endpoint: Schema.String })),
);

const name = Argument.String("name").pipe(Argument.withDescription("Lowercase writer name"));
const updateWriter = Effect.fn("TaskCache.manageWriter")(function* (
  name: string,
  revoke: boolean,
  initialize = false,
) {
  const registry = yield* WriterRegistry.WriterRegistry;
  let endpoint: string | undefined;
  if (!revoke && WriterRegistry.isWriterName(name)) {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* decodeTaskCache(
      yield* fs.readFileString(`${import.meta.dirname}/../../../.task-cache.json`),
    );
    endpoint = config.endpoint;
  }
  const file = yield* registry.update(name, revoke, endpoint, initialize);
  yield* Console.log(
    file === undefined
      ? `Removed ${name} from the local writer registry.`
      : `Private credential written to ${file}.`,
  );
  yield* Console.log(
    "Run alchemy deploy --stage prod from infra/task-cache to apply the writer changes.",
  );
});

const command = Command.make("task-cache").pipe(
  Command.withSubcommands([
    Command.make(
      "add-writer",
      { name, newRegistry: Flag.Boolean("new-registry").pipe(Flag.withDefault(false)) },
      ({ name, newRegistry }) => updateWriter(name, false, newRegistry),
    ),
    Command.make("revoke-writer", { name }, ({ name }) => updateWriter(name, true)),
  ]),
);

Command.run(command, { version: "1.0.0" }).pipe(
  Effect.provide(
    WriterRegistry.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
  NodeRuntime.runMain,
);
