import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./xcode.ts";

test(
  "Changes follows a branch checkout in the same folder",
  WEB,
  async ({ xcode, app, screen }) => {
    const project = await xcode.project("demo");
    const git = (...args: string[]) => run("git", args, { cwd: project });
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const branch of ["first-topic", "second-topic"]) {
          yield* git("switch", "-c", branch, "main");
          yield* fs.writeFileString(`${project}/${branch}.txt`, `${branch} change\n`);
          yield* git("add", `${branch}.txt`);
          yield* git(
            "-c",
            "user.name=Scenario",
            "-c",
            "user.email=scenario@example.invalid",
            "commit",
            "-m",
            branch,
          );
        }
        yield* git("switch", "first-topic");
      }),
    );
    const thread = await xcode.thread({ project, title: "Switch branches", messages: ["first"] });

    await xcode.open(thread, { threadDetailsItems: { changes: false } });
    await screen.getByRole("button", "Toggle right panel", { exact: true }).tap();
    await screen.getByRole("button", "Diff", { exact: true }).tap();
    await screen.getByRole("combobox", /^Change comparison target/).tap();
    await screen.getByRole("option", "main", { exact: true }).tap();
    await screen.getByRole("button", /^(Expand|Collapse) first-topic\.txt$/).waitFor();

    // Source Control replaces Diff in the panel. Switch from Git while Diff is still visible.
    await runPromise(git("switch", "second-topic"));
    await expect(screen.getByRole("button", /^(Expand|Collapse) second-topic\.txt$/)).toBeVisible();
    await app.screenshot("changes-after-checking-out-second-topic");
  },
);
