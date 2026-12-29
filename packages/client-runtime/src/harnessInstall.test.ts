import type { HarnessInstallState } from "@xcode/contracts";
import type { ServerHarness } from "@xcode/contracts";
import { expect, it } from "vite-plus/test";
import { harnessInstallStep, harnessProgram } from "./harnessInstall.ts";

it("follows an install by what the environment reports, until it reports the harness", () => {
  const codex = {
    driver: "codex",
    enabled: true,
    installed: false,
    checkedAt: "before",
    status: "error",
    auth: { status: "unauthenticated" },
    setup: { canAuthenticate: true, canInstall: true },
  } as ServerHarness;
  const idle = {
    phase: "idle",
    totalBytes: 96_400_000,
    downloadedBytes: 0,
  } as HarnessInstallState;
  const step = (installation: HarnessInstallState | null, harness = codex) =>
    harnessInstallStep(harness, installation, "Mac mini", "before", new Intl.NumberFormat("en"));

  // Nothing is offered until the environment has answered, as after a dropped connection.
  expect(step(null)).toMatchObject({ kind: "checking" });
  expect(step(idle)).toMatchObject({
    kind: "offer",
    note: "Runs OpenAI's installer, which may also change your shell profile.",
  });
  // X Code downloads this one into its own folder.
  const chatGpt = { ...codex, runtimePaths: { homePath: "/home/.codex", shadowHomePath: null } };
  expect(step(idle, chatGpt)).toMatchObject({
    note: "Downloads 97 MB to Mac mini.",
  });
  expect(
    step({ ...idle, phase: "downloading", downloadedBytes: 24_100_000, operationId: "one" }),
  ).toMatchObject({ kind: "running", percent: 25, operationId: "one" });
  expect(step({ ...idle, phase: "failed", message: "Disk full." })).toMatchObject({
    kind: "offer",
    retry: true,
    problem: "Disk full.",
  });
  expect(step({ ...idle, phase: "succeeded" })).toMatchObject({ kind: "checking" });
  expect(step({ ...idle, phase: "succeeded" }, { ...codex, installed: true })).toBeNull();
  // Removed again, or never found: the last install doesn't stand in the way of another.
  expect(step({ ...idle, phase: "succeeded" }, { ...codex, checkedAt: "after" })).toMatchObject({
    kind: "offer",
  });
});

it("offers each action for a downloaded program in one place on the harness's page", () => {
  const antigravity = {
    driver: "antigravity",
    enabled: true,
    installed: true,
    checkedAt: "now",
    status: "ready",
    auth: { status: "authenticated" },
    setup: { canAuthenticate: true, canInstall: true },
  } as ServerHarness;
  const behind = {
    phase: "idle",
    totalBytes: null,
    installedVersion: "1.5.1",
    version: "1.5.22",
    canRemove: true,
    message: null,
  } as HarnessInstallState;
  const program = (
    harness: ServerHarness,
    installation: HarnessInstallState,
    updateOffered = false,
  ) =>
    harnessProgram(
      harness,
      {},
      installation,
      { enabled: true, updateOffered },
      new Intl.NumberFormat("en"),
    );

  expect(program(antigravity, behind)).toMatchObject({
    action: "Update Antigravity",
    canRemove: true,
  });
  expect(program(antigravity, behind, true)).toMatchObject({ action: null, canRemove: true });
  // That it is installed goes without saying: the page has its version.
  expect(program(antigravity, { ...behind, installedVersion: "1.5.22" })).toMatchObject({
    status: null,
    action: "Reinstall Antigravity",
  });
  // Signing in offers the install. What a broken download left behind can still be removed.
  const missing = { ...antigravity, installed: false, status: "error" } as ServerHarness;
  const broken = { ...behind, phase: "failed", installedVersion: null } as HarnessInstallState;
  expect(program(missing, broken)).toMatchObject({ action: null, canRemove: true, problem: null });
  expect(program(missing, { ...broken, canRemove: false })).toBeNull();
});
