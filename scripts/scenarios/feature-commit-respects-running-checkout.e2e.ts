import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import { XCODEAPP_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { rpcClient, runPromise, test, WEB } from "./xcode.ts";

test(
  "Committing on a new branch leaves a running thread's checkout alone",
  WEB,
  async ({ xcode, app, screen }) => {
    const project = await xcode.project("demo");
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    await git("config", "user.name", "Scenario");
    await git("config", "user.email", "scenario@example.invalid");

    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(XCODEAPP_HOME, app.baseUrl);
        yield* client.subscribeServerConfig({}).pipe(
          Stream.filter((event) => {
            const harnesses =
              event.type === "snapshot"
                ? event.config.harnesses
                : event.type === "harnessStatuses"
                  ? event.payload.harnesses
                  : [];
            const replay = harnesses.find((harness) => harness.instanceId === "devReplay");
            return ["multi-turn", "question"].every((slug) =>
              replay?.models.some((model) => model.slug === slug),
            );
          }),
          Stream.runHead,
        );
      }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
    );

    const idle = await xcode.thread({
      project,
      title: "Commit here",
      messages: ["Start"],
    });
    const running = await xcode.thread({
      project,
      title: "Waiting for input",
      messages: ["Ask me a question"],
      model: "question",
    });
    await xcode.open(running);
    await screen.getByRole("button", "Stop generation").waitFor();
    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.writeFileString(`${project}/README.md`, "A local edit\n"),
      ),
    );

    await xcode.open(idle, { threadDetailsItems: { gitActions: true } });
    await screen.getByRole("button", "Git action options").tap();
    await screen.getByRole("menuitem", "Commit", { exact: true }).tap();
    await screen.getByPlaceholder("Leave empty to auto-generate").fill("Add local notes");
    await screen.getByRole("button", "Commit on new branch", { exact: true }).tap();
    await screen.getByText(/^Committed [0-9a-f]+$|^Action failed$/).waitFor();
    await app.screenshot("checkout-after-feature-commit");
    expect((await git("branch", "--show-current")).stdout.trim()).toBe("main");
    await screen.getByText(/'Waiting for input' is still working in this checkout/).waitFor();
  },
);
