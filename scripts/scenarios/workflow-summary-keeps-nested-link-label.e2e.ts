import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { XCODEAPP_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./xcode.ts";

const DEFINITION = `export default Xcode.workflow("review-links", { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () {
    yield* Xcode.step("Check draft", { returns: Schema.String },
      Effect.fail("See [Review [draft]](https://example.com/a_(b))."));
  }));
`;

test("Workflow timeline keeps nested link labels", WEB, async ({ xcode, app, screen }) => {
  const definition = await runPromise(
    Effect.gen(function* () {
      return (yield* Path.Path).join(XCODEAPP_HOME, "workflows", "review-links.ts");
    }),
  );
  const workflowsOn = (on: boolean) =>
    runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(XCODEAPP_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: on } });
      }).pipe(Effect.scoped),
    );

  try {
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.dirname(definition), { recursive: true });
        yield* fs.writeFileString(definition, DEFINITION);
      }),
    );
    await xcode.project("demo");
    await workflowsOn(true);
    const started = await runPromise(
      makeState(XCODEAPP_HOME).cli(["workflow", "start", "review-links", "--key", "one", "--json"]),
    );
    const { run } = JSON.parse(started.stdout);
    await xcode.open(`/workflows?run=${run.runId}`);

    const step = screen.getByRole("button", /^Check draft See/);
    const summary = step.getByText(/^See /);
    await summary.waitFor({ timeout: 30_000 });
    await app.screenshot("workflow-timeline-summary");
    await expect(summary).toHaveText("See Review [draft].");
  } finally {
    await workflowsOn(false);
    await runPromise(
      Effect.gen(function* () {
        yield* (yield* FileSystem.FileSystem).remove(definition, { force: true });
      }),
    );
  }
});
