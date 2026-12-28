import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { XCODEAPP_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, type Xcode } from "./xcode.ts";

const SettingsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeSettings = Schema.decodeEffect(SettingsJson);
const encodeSettings = Schema.encodeEffect(SettingsJson);

const planAgent = (markdown: string) => `
import { createInterface } from "node:readline";

const sessionId = "proposed-plan-scenario";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const update = (update) => send({ method: "session/update", params: { sessionId, update } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 2, info: { name: "plan-agent", version: "1.0.0" } } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId } });
  } else if (method === "session/prompt") {
    // ACP v2 needs the user echo before idle can settle the CLI's --wait.
    update({ sessionUpdate: "user_message", messageId: "plan-request", content: params.prompt });
    update({ sessionUpdate: "plan_update", plan: { type: "markdown", planId: "release", content: ${JSON.stringify(markdown)} } });
    update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    send({ id, result: {} });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

export async function withProposedPlan(
  xcode: Xcode,
  origin: string,
  markdown: string,
  verify: () => Promise<void>,
) {
  const project = await xcode.project("demo", { "plan-agent.mjs": planAgent(markdown) });
  const restoreSettings = await runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const settingsPath = path.join(XCODEAPP_HOME, "userdata/settings.json");
      const original = yield* fs.readFileString(settingsPath);
      const settings = yield* decodeSettings(original);
      const harness = {
        driver: "acpRegistry",
        displayName: "Plan Agent",
        enabled: true,
        config: {
          source: "local",
          commandPath: process.execPath,
          commandArgs: [path.join(project, "plan-agent.mjs")],
        },
      };
      const harnessInstances = {
        ...(settings.harnessInstances as object),
        "plan-agent": harness,
      };
      yield* fs.writeFileString(
        settingsPath,
        yield* encodeSettings({ ...settings, harnessInstances }),
      );
      return fs.writeFileString(settingsPath, original);
    }),
  );

  try {
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(XCODEAPP_HOME, origin);
        yield* client.subscribeServerConfig({}).pipe(
          Stream.filter((event) =>
            (event.type === "snapshot"
              ? event.config.harnesses
              : event.type === "harnessStatuses"
                ? event.payload.harnesses
                : []
            ).some((harness) => harness.instanceId === "plan-agent"),
          ),
          Stream.runHead,
        );
      }).pipe(Effect.scoped),
    );
    const { cli } = makeState(XCODEAPP_HOME);
    const started = await runPromise(
      cli([
        "thread",
        "start",
        project,
        "Propose the release plan.",
        "--title",
        "Release",
        "--harness",
        "plan-agent",
        "--model",
        "default",
        "--wait",
        "--json",
      ]),
    );
    const { threadId } = JSON.parse(started.stdout) as { threadId: string };
    await xcode.open({ threadId });
    await verify();
  } finally {
    await runPromise(restoreSettings);
  }
}
