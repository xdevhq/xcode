import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { run, ScenarioError } from "./shell.ts";
import { runPromise, test, WEB } from "./xcode.ts";

test(
  "A failed partial commit on a new branch keeps excluded files out of the retry",
  WEB,
  async ({ xcode, app, screen }) => {
    const project = await xcode.project("demo");
    const thread = await xcode.thread({ project, title: "Partial commit", messages: ["Start"] });
    const hook = `${project}/.git/hooks/pre-commit`;
    const git = (...args: string[]) => run("git", args, { cwd: project });

    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(hook, "#!/bin/sh\necho 'Commit rejected by hook' >&2\nexit 1\n");
        yield* fs.chmod(hook, 0o755);
        yield* git("config", "core.hooksPath", ".git/hooks");
        yield* git("config", "user.name", "Scenario");
        yield* git("config", "user.email", "scenario@example.invalid");
        yield* fs.writeFileString(`${project}/include.txt`, "Include this change\n");
        yield* fs.writeFileString(`${project}/later.txt`, "Save this change for later\n");
      }),
    );

    await xcode.open(thread, { threadDetailsItems: { gitActions: true } });
    const openCommit = async () => {
      await screen.getByRole("button", "Git action options").tap();
      await screen.getByRole("menuitem", "Commit", { exact: true }).tap();
      await screen.getByRole("button", "Open later.txt in editor").waitFor();
    };
    const laterFile = screen.getByRole("button", "Open later.txt in editor");
    await openCommit();
    await screen.getByRole("button", "Edit", { exact: true }).tap();
    await screen.getByRole("checkbox", "Include later.txt").tap();
    await screen
      .getByRole("button", "Include later.txt", { exact: true })
      .getByText("Excluded", { exact: true })
      .waitFor();
    await screen.getByPlaceholder("Leave empty to auto-generate").fill("Commit the first change");
    await screen.getByRole("button", "Commit on new branch", { exact: true }).tap();
    const failure = screen.getByText("Action failed", { exact: true });
    await failure.waitFor();
    const currentBranch = (await runPromise(git("branch", "--show-current"))).stdout.trim();
    if (!currentBranch.startsWith("feature/")) {
      throw new ScenarioError({
        message: `Expected a feature branch after the failure, got ${currentBranch}`,
      });
    }
    await screen.getByRole("button", "Dismiss notification", { exact: true }).tap();
    await failure.waitFor({ state: "detached" });

    await openCommit();
    await app.screenshot("file-selection-after-failed-commit");
    await expect(laterFile).toHaveText(/Excluded/);

    await runPromise(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(hook)));
    await screen.getByPlaceholder("Leave empty to auto-generate").fill("Commit the first change");
    await screen.getByRole("button", "Commit", { exact: true }).tap();
    await screen.getByText(/^Committed [0-9a-f]+$/).waitFor();
    const { stdout } = await runPromise(
      git("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"),
    );
    expect(stdout.trim()).toBe("include.txt");
  },
);
