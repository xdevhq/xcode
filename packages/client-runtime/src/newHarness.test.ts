import type { AcpRegistrySearchAgent } from "@xcode/contracts";
import { EnvironmentId } from "@xcode/contracts/baseSchemas";
import { HarnessDriverKind, type HarnessInstanceConfig, HarnessInstanceId } from "@xcode/contracts";
import { SecretProviderId } from "@xcode/contracts";
import type { ServerHarness } from "@xcode/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@xcode/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { settleFormSave, startFormSave } from "./environmentForm.ts";
import {
  addHarnessTo,
  chooseAcpAgent,
  chooseNewHarness,
  newHarnessOptions,
  hasNewHarnessInput,
  newHarnessAwaitsSignIn,
  newHarnessSecret,
  newHarnessSignIn,
  newHarnessVariable,
  updateNewHarnessVariable,
  updateNewHarnessSecret,
  type NewHarnessForm,
  newHarnessForm,
  newHarnessView,
  sameSentHarness,
  toggleNewHarnessEnvironment,
  updateNewHarness,
  updateNewHarnessText,
} from "./newHarness.ts";
import type { HarnessesEnvironment } from "./harnessesMatrix.ts";

const claude = {
  key: "claudeAgent",
  driverKind: HarnessDriverKind.make("claudeAgent"),
  label: "Claude",
};
const uuid = () => "uuid";
const environment = (
  id: string,
  harnessInstances: Record<string, HarnessInstanceConfig> = {},
  online = true,
): HarnessesEnvironment => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  machine: "server",
  online,
  canManage: true,
  canWriteSettings: true,
  harnesses: [],
  config: online
    ? ({
        environment: { label: id, capabilities: {} },
        settings: { ...DEFAULT_SERVER_SETTINGS, harnessInstances },
      } as unknown as HarnessesEnvironment["config"])
    : null,
});
const view = (form: NewHarnessForm, ...environments: HarnessesEnvironment[]) =>
  newHarnessView(form, environments)!;

describe("new harness", () => {
  it("adds a signed-in config folder as another account, with an ID free on every environment", () => {
    const work = { driver: claude.driverKind, displayName: "Work" };
    const mac = environment("mac");
    const mini = environment("mini", { claudeAgent_work: work });
    let form = updateNewHarness(chooseNewHarness(newHarnessForm([mac, mini]), claude, uuid), {
      label: " Work ",
    });
    expect(view(form, mac, mini).targets.chosen).toEqual([]);
    form = toggleNewHarnessEnvironment(form, mac.environmentId);
    form = toggleNewHarnessEnvironment(form, mini.environmentId);
    const { instance } = view(form, mac, mini).description!;
    form = updateNewHarnessText(form, instance, "config.homePath", "~/.claude-work");
    expect(view(form, mac, mini).sent).toEqual({
      instanceId: "claudeAgent_work_2",
      instance: {
        driver: "claudeAgent",
        enabled: true,
        displayName: "Work",
        config: { homePath: "~/.claude-work" },
      },
    });
  });

  it("adds an agent only where its download worked", async () => {
    const mac = environment("mac");
    const mini = environment("mini");
    const [registry] = newHarnessOptions([mac, mini]).agents;
    let form = chooseNewHarness(newHarnessForm([mac, mini]), registry!, uuid);
    form = toggleNewHarnessEnvironment(form, mac.environmentId);
    form = toggleNewHarnessEnvironment(form, mini.environmentId);
    form = chooseAcpAgent(form, {
      id: "devin",
      name: "Devin",
      icon: null,
    } as AcpRegistrySearchAgent);
    const { sent } = view(form, mac, mini);
    const created: string[] = [];
    const outcome = await addHarnessTo(
      [mac, mini],
      sent!,
      () => ({}),
      async (id) => {
        created.push(id);
        return AsyncResult.success(null);
      },
      async (id, agentId) =>
        id === "mini" && agentId === "devin"
          ? AsyncResult.failure(Cause.fail(new Error("No build for this machine.")))
          : AsyncResult.success(null),
    );
    expect(created).toEqual(["mac"]);
    expect(
      outcome.failed.map(({ environment: { label }, reason }) => [label, reason(mSource)]),
    ).toEqual([["mini", "No build for this machine."]]);
    expect(sent).toMatchObject({
      instanceId: "acpRegistry_devin",
      instance: { displayName: "Devin" },
    });

    // Where it already is, there is nothing to add, so the rest is not held up.
    const has = environment("mini", { other: sent!.instance });
    expect(view(form, mac, has).targets).toMatchObject({ chosen: [{ label: "mac" }], waiting: [] });
    const choice = settleFormSave(form.choice, sent!, new Set(), outcome, sameSentHarness);
    form = chooseAcpAgent({ ...form, choice }, {
      id: "amp",
      name: "Amp",
      icon: null,
    } as AcpRegistrySearchAgent);
    expect(view(form, mac, mini).sent).toMatchObject({ instance: { config: { agentId: "amp" } } });
  });

  it("keeps a secret as typed, and drops a reference once the environments change", () => {
    const mac = environment("mac");
    const openCode = {
      key: "opencode",
      driverKind: HarnessDriverKind.make("opencode"),
      label: "OpenCode",
    };
    const id = "config.serverPassword";
    let form = chooseNewHarness(newHarnessForm([mac]), openCode, uuid);
    expect(hasNewHarnessInput(form, [mac])).toBe(false);
    // Typing a name must not look like the environment asking for one, which mounts the field again.
    expect(view(updateNewHarness(form, { label: "O" }), mac).needsName).toBe(false);
    form = updateNewHarnessSecret(form, id, { sourceId: null, text: "typed" });
    expect(hasNewHarnessInput(form, [mac])).toBe(true);
    expect(newHarnessSecret(view(form, mac), id)).toMatchObject({ draft: { text: "typed" } });
    expect(view(form, mac).sent).toMatchObject({
      instanceId: "opencode",
      instance: { displayName: "OpenCode", config: { serverPassword: "typed" } },
    });
    form = updateNewHarnessSecret(form, id, {
      sourceId: SecretProviderId.make("vault"),
      text: "not a reference",
    });
    expect(view(form, mac)).toMatchObject({ sent: null, problems: [id] });
    form = toggleNewHarnessEnvironment(form, mac.environmentId);
    expect(view(form, mac).problems).toEqual([]);

    const mini = environment("mini");
    form = toggleNewHarnessEnvironment(form, mac.environmentId);
    const { sent } = view(form, mac);
    const reference = { _tag: "SecretReference", provider: "vault", reference: "op://a/b" };
    const draft = {
      ...sent!,
      instance: { ...sent!.instance, config: { serverPassword: reference } },
    };
    const choice = settleFormSave(
      form.choice,
      draft,
      new Set(),
      { saved: [mac], failed: [] },
      sameSentHarness,
    );
    form = toggleNewHarnessEnvironment({ ...form, choice }, mini.environmentId);
    expect(view(form, mac, mini).targets).toMatchObject({ chosen: [], stuck: true });
  });

  it("keeps a command's variables as typed and sends them once they are right", () => {
    const mac = environment("mac");
    const [, manual] = newHarnessOptions([mac]).agents;
    let form = chooseNewHarness(newHarnessForm([mac]), manual!, uuid);
    form = updateNewHarness(form, { label: "Dash", config: { source: "local" } });
    expect(view(form, mac).problems).toEqual(["config.commandPath"]);
    form = updateNewHarness(form, { config: { source: "local", commandPath: "dsh" } });
    const { id, form: blank } = newHarnessVariable();
    form = updateNewHarnessVariable(form, id, blank);
    expect(view(form, mac)).toMatchObject({ problems: [], listedVariables: [] });
    const value = { sourceId: null, text: "typed" };
    form = updateNewHarnessVariable(form, id, { ...blank, name: "NOT A NAME", value });
    expect(view(form, mac)).toMatchObject({ sent: null, problems: ["variables"] });
    form = updateNewHarnessVariable(form, id, { ...blank, name: "API_KEY", value });
    expect(view(form, mac).sent?.instance).toMatchObject({
      displayName: "Dash",
      environment: [{ name: "API_KEY", value: "typed", sensitive: true }],
    });
  });

  it("shows why an added agent can't run, and offers a sign-in only where there is one", () => {
    const sent = { instanceId: HarnessInstanceId.make("acpRegistry_true"), instance: {} as never };
    const agent = {
      instanceId: sent.instanceId,
      driver: "acpRegistry",
      enabled: true,
      installed: true,
      status: "warning",
      auth: { status: "unknown" },
      message: "The ACP agent could not create a test session.",
      setup: { canInstall: false, canAuthenticate: false },
    } as unknown as ServerHarness;
    expect(newHarnessSignIn({ harnesses: [agent] }, sent)).toEqual({
      account: null,
      status: { tone: "warning", title: "Needs attention", detail: agent.message },
    });
    expect(newHarnessAwaitsSignIn([{ harnesses: [agent] }], sent)).toBe(false);
    const signsIn = { ...agent, setup: { canInstall: false, canAuthenticate: true } };
    expect(newHarnessSignIn({ harnesses: [signsIn] }, sent)).toMatchObject({
      account: signsIn,
      status: { detail: agent.message },
    });
  });

  it("retries only what is missing with the same ID, and counts a write whose reply was lost", () => {
    const mac = environment("mac");
    const mini = environment("mini");
    let form = chooseNewHarness(newHarnessForm([mac]), claude, uuid);
    form = toggleNewHarnessEnvironment(form, mini.environmentId);
    // Its own name would not tell this account from the one that is already there.
    expect(view(form, mac, mini)).toMatchObject({ draft: { label: "" }, problems: ["name"] });
    expect(view(updateNewHarness(form, { label: "Claude" }), mac, mini).problems).toEqual(["name"]);
    form = updateNewHarness(form, { label: "Side" });
    const sent = view(form, mac, mini).sent!;
    const choice = settleFormSave(
      startFormSave(form.choice, [mac, mini]),
      sent,
      new Set(),
      { saved: [mac], failed: [{ environment: mini, reason: () => "dropped" }] },
      sameSentHarness,
    );
    form = updateNewHarness({ ...form, choice }, { label: "Changed" });

    const saved = { [sent.instanceId]: sent.instance };
    const partly = view(form, environment("mac", saved), mini);
    expect(partly.sent).toEqual(sent);
    expect(partly.targets).toMatchObject({ chosen: [{ label: "mini" }], complete: false });
    // The locked fields say what the others will get.
    expect(partly.draft.label).toBe("Side");
    const other = { [sent.instanceId]: { ...sent.instance, config: { homePath: "~/.other" } } };
    expect(view(form, environment("mac", saved), environment("mini", other)).targets.complete).toBe(
      false,
    );
    expect(view(form, environment("mac", saved), environment("mini", saved)).targets).toMatchObject(
      { chosen: [], complete: true, landed: true },
    );

    // A refused write sent nothing, so what is there belongs to another account.
    const refused = settleFormSave(
      { ...form.choice, doubted: new Set() },
      sent,
      new Set([mac.environmentId]),
      { saved: [], failed: [{ environment: mini, reason: () => "taken", refused: true }] },
      sameSentHarness,
    );
    expect(
      view({ ...form, choice: refused }, environment("mac", saved), environment("mini", saved))
        .targets.complete,
    ).toBe(false);
  });
});
