import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  HarnessDriverKind,
  HarnessInstanceId,
  type HarnessAuthState,
  type ServerHarness,
  type UnifiedSettings,
} from "@xcode/contracts";
import { AsyncResult, type Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { act, render } from "../../../test/render";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { harnessManualRefreshStampAtom } from "../../state/server";
import { EnvironmentHarnessSettings } from "./HarnessSettingsPanel";

const state = vi.hoisted(() => ({
  harnesses: null as unknown as Atom.Writable<ReadonlyArray<ServerHarness>>,
  harnessAuthQuery: null as unknown,
  harnessAuth: null as HarnessAuthState | null,
  settings: null as unknown as UnifiedSettings,
  canManageHarnesses: true,
  canWriteSettings: true,
  searchTargetId: null as string | null,
  readEnvironmentIds: [] as string[],
  updateEnvironmentIds: [] as string[],
  mutationEnvironmentIds: [] as string[],
  refresh: vi.fn(),
  updateHarness: vi.fn(),
  uninstall: vi.fn(),
  acceptUrlAuth: vi.fn(),
  updateSettings: vi.fn(),
  updateModelPreferences: vi.fn(),
  mutateHarnessInstance: vi.fn(),
  confirm: vi.fn<() => Promise<boolean>>(),
  openInstance: vi.fn(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const harnesses = Atom.make<ReadonlyArray<ServerHarness>>([]).pipe(Atom.keepAlive);
  state.harnesses = harnesses;
  const config = Atom.make(null);
  const harnessAuth = Atom.make(null);
  state.harnessAuthQuery = harnessAuth;
  const commandLabels = {
    refreshHarnesses: "refresh",
    updateHarness: "update",
    uninstallAcpRegistryManagedBinary: "uninstall",
    acceptAcpRegistryUrlAuth: "accept-url-auth",
  } as const;
  const labelled = Object.fromEntries(
    Object.entries(commandLabels).map(([key, label]) => [
      key,
      { ...actual.serverEnvironment[key as keyof typeof commandLabels], label },
    ]),
  );
  return {
    ...actual,
    harnessesIgnoringCheckedAtAtom: (() => harnesses) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      ...labelled,
      configValueAtom: (() => config) as never,
      harnessAuthState: (() => harnessAuth) as never,
      harnessesValueAtom: (() => harnesses) as never,
    } as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label?: string }) =>
    ({
      refresh: state.refresh,
      update: state.updateHarness,
      uninstall: state.uninstall,
      "accept-url-auth": state.acceptUrlAuth,
    })[command.label ?? ""] ?? vi.fn()) as never,
}));
vi.mock(import("~/localApi"), async (original) => {
  const api = { dialogs: { confirm: state.confirm } };
  return {
    ...(await original()),
    readLocalApi: (() => api) as never,
    ensureLocalApi: (() => api) as never,
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => ({
    data: query === state.harnessAuthQuery ? state.harnessAuth : null,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: ((environmentId: string) => {
    state.readEnvironmentIds.push(environmentId);
    return state.settings;
  }) as never,
  useUpdateEnvironmentSettings: ((environmentId: string) => {
    state.updateEnvironmentIds.push(environmentId);
    return state.updateSettings;
  }) as never,
  useUpdateEnvironmentModelPreferences: (() => state.updateModelPreferences) as never,
  usePersistEnvironmentHarnessInstanceMutation: ((environmentId: string) => {
    state.mutationEnvironmentIds.push(environmentId);
    return state.mutateHarnessInstance;
  }) as never,
}));
vi.mock(import("../../state/session"), async (original) => {
  const scope = (environmentId: string, requested: string) =>
    environmentId === "remote-device" &&
    (requested === "harnesses:manage"
      ? state.canManageHarnesses
      : requested === "settings:write"
        ? state.canWriteSettings
        : requested === "orchestration:read");
  return {
    ...(await original()),
    useEnvironmentScope: scope as never,
    readEnvironmentScope: scope as never,
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => []) as never,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () => state.searchTargetId,
  SettingsRow: (({
    id,
    title,
    description,
    status,
    control,
    children,
  }: {
    id?: string;
    title: ReactNode;
    description?: ReactNode;
    status?: ReactNode;
    control?: ReactNode;
    children?: ReactNode;
  }) => (
    <div id={id}>
      <h4>{title}</h4>
      {description}
      {status}
      {control}
      {children}
    </div>
  )) as never,
}));
vi.mock(import("./UsageHarnessSettings"), async (original) => ({
  ...(await original()),
  UsageHarnessSettings: (() => null) as never,
}));
vi.mock(import("../HarnessUpdatesAction"), async (original) => ({
  ...(await original()),
  HarnessUpdatesAction: (() => null) as never,
  UncheckedHarnessesNote: (() => null) as never,
}));

const environmentId = EnvironmentId.make("remote-device");
const codexId = HarnessInstanceId.make("codex");
const customId = HarnessInstanceId.make("codex_work");

function harness(): ServerHarness {
  return {
    instanceId: codexId,
    driver: HarnessDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-07-24T12:00:00.000Z",
    models: [
      { slug: "chosen", name: "Chosen", provider: "test", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      updateCommand: "pnpm add -g @openai/codex@latest",
      canUpdate: true,
      checkedAt: "2026-07-24T12:00:00.000Z",
      message: "Update available.",
    },
  };
}

const setHarnesses = (harnesses: ReadonlyArray<ServerHarness>) =>
  act(async () => appAtomRegistry.set(state.harnesses, harnesses));

function panel(options?: {
  readonly readOnly?: boolean;
  readonly openInstanceId?: HarnessInstanceId;
}) {
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <div className="@container/harnesses">
        <EnvironmentHarnessSettings
          environmentId={environmentId}
          environmentLabel="Remote device"
          {...(options?.readOnly === undefined ? {} : { readOnly: options.readOnly })}
          openInstanceId={options?.openInstanceId}
          onOpenInstance={state.openInstance}
        />
      </div>
    </RegistryContext.Provider>
  );
}

async function setup() {
  await page.viewport(1280, 900);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.canManageHarnesses = true;
  state.canWriteSettings = true;
  state.searchTargetId = null;
  state.harnessAuth = null;
  state.readEnvironmentIds = [];
  state.updateEnvironmentIds = [];
  state.mutationEnvironmentIds = [];
  state.updateSettings.mockReset();
  state.updateModelPreferences.mockReset();
  state.mutateHarnessInstance.mockReset().mockResolvedValue(AsyncResult.success({}));
  state.confirm.mockReset().mockResolvedValue(false);
  state.openInstance.mockReset();
  state.refresh.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.updateHarness.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.uninstall.mockReset().mockResolvedValue(AsyncResult.success({}));
  state.acceptUrlAuth.mockReset().mockResolvedValue(AsyncResult.success({ accepted: true }));
  await setHarnesses([]);
}

describe("EnvironmentHarnessSettings routing", () => {
  it("does not substitute another account when the requested instance was removed", async () => {
    await setup();
    await setHarnesses([harness()]);
    await using _screen = await render(panel({ openInstanceId: customId }));
    await expect
      .element(page.getByText("This harness is no longer available on this device."))
      .toBeVisible();
    expect(state.updateSettings).not.toHaveBeenCalled();
  });

  it("updates one provider instance without sending a stale whole map", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      harnessInstances: {
        [customId]: {
          driver: HarnessDriverKind.make("codex"),
          enabled: true,
          displayName: "Work",
        },
      },
    };
    await using _screen = await render(panel({ openInstanceId: customId }));
    await userEvent.click(page.getByRole("switch", { name: "Enable Work" }).first());

    expect(state.mutateHarnessInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: customId,
        instance: { driver: HarnessDriverKind.make("codex"), enabled: false, displayName: "Work" },
      },
      {},
    );
  });

  it("routes explicit ACP browser authentication consent to the selected environment", async () => {
    await setup();
    const instanceId = HarnessInstanceId.make("acpRegistry_antigravity");
    const action = {
      elicitationId: "google-login-1",
      url: "https://accounts.google.com/login",
      message: "Continue with Google",
    };
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      harnessInstances: {
        [instanceId]: {
          driver: HarnessDriverKind.make("acpRegistry"),
          enabled: true,
          config: { agentId: "antigravity" },
        },
      },
    };
    await setHarnesses([
      {
        ...harness(),
        instanceId,
        driver: HarnessDriverKind.make("acpRegistry"),
        auth: { status: "unauthenticated", action },
      },
    ]);
    await using _screen = await render(panel({ openInstanceId: instanceId }));
    const link = page.getByRole("link", { name: "Continue authentication" });
    link.element().addEventListener("click", (event) => event.preventDefault());
    await userEvent.click(link);

    expect(state.acceptUrlAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, elicitationId: action.elicitationId },
    });
  });

  it("lists an ACP instance once when its id is a built-in driver's default id", async () => {
    await setup();
    const instanceId = HarnessInstanceId.make("antigravity");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      harnessInstances: {
        [instanceId]: {
          driver: HarnessDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "Antigravity",
          config: { source: "local", commandPath: "/path/to/acp-agent", commandArgs: ["acp"] },
        },
      },
    };
    await setHarnesses([
      {
        ...harness(),
        instanceId,
        driver: HarnessDriverKind.make("acpRegistry"),
        displayName: "Antigravity",
      },
    ]);
    await using _screen = await render(panel());
    const rows = page.getByRole("navigation").getByRole("button", { name: /Antigravity/ });
    await expect.element(rows.first()).toBeVisible();

    expect(rows.elements()).toHaveLength(1);
  });

  it("switches a ChatGPT connection to the Codex CLI in the folder it already uses", async () => {
    await setup();
    const codex = HarnessDriverKind.make("codex");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      harnessInstances: {
        [codexId]: {
          driver: codex,
          enabled: true,
          config: { enabled: true, setupMode: "managed" },
        },
      },
    };
    state.harnessAuth = {
      instanceId: codexId,
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      methods: [{ id: "chatgpt-profile:work", name: "Work", description: null, type: "agent" }],
    };
    await setHarnesses([
      {
        ...harness(),
        auth: { status: "unauthenticated" },
        setup: { canAuthenticate: true, canInstall: true },
        runtimePaths: { homePath: "/home/me/.codex", shadowHomePath: null },
      },
    ]);
    await using _screen = await render(panel({ openInstanceId: codexId }));
    await expect.element(page.getByRole("button", { name: "Reconnect account" })).toBeVisible();
    state.confirm.mockResolvedValue(true);
    await userEvent.click(page.getByRole("button", { name: "Switch", exact: true }).element());

    await vi.waitFor(() => expect(state.mutateHarnessInstance).toHaveBeenCalledOnce());
    expect(state.mutateHarnessInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: codexId,
        instance: {
          driver: codex,
          enabled: true,
          config: {
            enabled: true,
            setupMode: "existing",
            switchedFromChatGpt: true,
            homePath: "/home/me/.codex",
          },
        },
      },
      {},
    );
  });
});

describe("EnvironmentHarnessSettings instance removal", () => {
  it("offers delete for an ACP instance whose id is a built-in driver's default id", async () => {
    await setup();
    const instanceId = HarnessInstanceId.make("antigravity");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      harnessInstances: {
        [instanceId]: {
          driver: HarnessDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "Antigravity",
          config: { source: "local", commandPath: "/path/to/acp-agent", commandArgs: ["acp"] },
        },
      },
    };
    await using _screen = await render(panel({ openInstanceId: instanceId }));

    await userEvent.click(page.getByRole("button", { name: "More actions for Antigravity" }));
    await expect.element(page.getByRole("menuitem", { name: "Remove harness" })).toBeVisible();
  });

  it("deletes a custom instance only once the user confirms", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      harnessInstances: {
        [customId]: { driver: HarnessDriverKind.make("codex"), enabled: true },
      },
    };
    await using _screen = await render(panel({ openInstanceId: customId }));
    const remove = async () => {
      await userEvent.click(page.getByRole("button", { name: "More actions for Codex" }));
      await userEvent.click(page.getByRole("menuitem", { name: "Remove harness" }));
    };
    await remove();

    expect(state.mutateHarnessInstance).not.toHaveBeenCalled();
    expect(state.confirm).toHaveBeenCalledOnce();

    state.confirm.mockResolvedValue(true);
    await remove();
    await vi.waitFor(() =>
      expect(state.mutateHarnessInstance).toHaveBeenCalledWith({
        operation: "remove",
        instanceId: customId,
      }),
    );
    await vi.waitFor(() => expect(state.openInstance).toHaveBeenCalledWith(null));
  });
  it("keeps an edit made while the previous one is still saving", async () => {
    await setup();
    const driver = HarnessDriverKind.make("codex");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      harnessInstances: { [customId]: { driver, displayName: "Work" } },
    };
    const finish: Array<() => void> = [];
    state.mutateHarnessInstance.mockImplementation(
      ({ instance }) =>
        new Promise((resolve) => {
          finish.push(() =>
            resolve(AsyncResult.success({ harnessInstances: { [customId]: instance } })),
          );
        }),
    );
    await using _screen = await render(panel({ openInstanceId: customId }));

    await userEvent.fill(page.getByRole("textbox", { name: "Display name" }), "Home");
    await userEvent.click(page.getByRole("switch", { name: /in Usage/ }));
    await vi.waitFor(() => expect(finish).toHaveLength(1));
    finish[0]!();
    await vi.waitFor(() => expect(finish).toHaveLength(2));
    finish[1]!();

    expect(state.mutateHarnessInstance).toHaveBeenLastCalledWith(
      {
        operation: "upsert",
        instanceId: customId,
        instance: { driver, displayName: "Home", usageAccess: "allowed" },
      },
      {},
    );
  });

  it("lets a provider manager without settings access turn on automatic CLI updates", async () => {
    await setup();
    state.canWriteSettings = false;
    await using _screen = await render(panel());
    await userEvent.click(page.getByRole("switch", { name: "Automatically update harness CLIs" }));

    expect(state.updateSettings).toHaveBeenCalledWith({ autoUpdateHarnesses: true });
  });

  it("records the latest server checkedAt on refresh completion after a concurrent harness push", async () => {
    await setup();
    const initial = harness();
    await setHarnesses([initial]);
    let resolveRefresh!: (value: AsyncResult.AsyncResult<undefined>) => void;
    state.refresh.mockImplementationOnce(
      () =>
        new Promise<AsyncResult.AsyncResult<undefined>>((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    await using _screen = await render(panel());
    await userEvent.click(page.getByRole("button", { name: /Refresh harness status/ }));
    expect(state.refresh).toHaveBeenCalledTimes(1);

    // A concurrent harness push advances checkedAt before the refresh RPC resolves.
    const concurrentCheckedAt = "2026-07-24T12:01:00.000Z";
    await setHarnesses([{ ...initial, checkedAt: concurrentCheckedAt }]);

    await act(async () => {
      resolveRefresh(AsyncResult.success(undefined));
    });

    await expect
      .poll(
        () => appAtomRegistry.get(harnessManualRefreshStampAtom(environmentId))?.serverCheckedAt,
      )
      .toBe(concurrentCheckedAt);
  });
});
