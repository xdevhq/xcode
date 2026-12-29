import { RegistryContext } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthHarnessesManageScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  HarnessDriverKind,
  HarnessInstanceId,
  type AuthSessionState,
  type HarnessAuthState,
  type HarnessInstallState,
  type ServerHarness,
} from "@xcode/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";
import { createLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { WelcomePage } from "./WelcomePage";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
type Live<A> = Atom.Writable<AsyncResult.AsyncResult<A | null, never>>;
const state = vi.hoisted(() => ({
  session: null as unknown,
  harnesses: null as unknown,
  config: null as unknown,
  installs: new Map<string, unknown>(),
  auths: new Map<string, unknown>(),
  refreshHarnesses: vi.fn(),
  mutateHarnessInstance: vi.fn(),
  startHarnessInstall: vi.fn(),
  cancelHarnessInstall: vi.fn(),
  startHarnessAuth: vi.fn(),
  respondHarnessAuth: vi.fn(),
  completeHarnessAuth: vi.fn(),
  cancelHarnessAuth: vi.fn(),
  openTerminal: vi.fn(),
  writeTerminal: vi.fn(),
  closeTerminal: vi.fn(),
  openExternal: vi.fn(),
}));

vi.mock(import("@xcode/client-runtime/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createEnvironmentSessionAtoms: ((runtime: never) => ({
      ...actual.createEnvironmentSessionAtoms(runtime),
      sessionStateAtom: () => state.session,
    })) as never,
  };
});
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentIdentities: (() => [{ environmentId: "primary", label: "primary" }]) as never,
  usePrimaryEnvironmentId: (() => "primary") as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: (() => ({ shell: { openExternal: state.openExternal } })) as never,
}));
// Each instance's install and sign-in stream, which a test drives by setting its atom.
function liveAtom(map: Map<string, unknown>, instanceId: string) {
  let atom = map.get(instanceId);
  if (atom === undefined) {
    atom = Atom.make(AsyncResult.success(null)).pipe(Atom.keepAlive);
    map.set(instanceId, atom);
  }
  return atom;
}
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  type Target = { input: { instanceId: string } };
  return {
    ...actual,
    environmentHarnessesIgnoringCheckedAtAtom: (() => state.harnesses) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      harnessesValueAtom: (() => state.harnesses) as never,
      configValueAtom: (() => state.config) as never,
      harnessInstallState: ((target: Target) =>
        liveAtom(state.installs, target.input.instanceId)) as never,
      harnessAuthState: ((target: Target) =>
        liveAtom(state.auths, target.input.instanceId)) as never,
      refreshHarnesses: "refreshHarnesses" as never,
      mutateHarnessInstance: "mutateHarnessInstance" as never,
      startHarnessInstall: "startHarnessInstall" as never,
      cancelHarnessInstall: "cancelHarnessInstall" as never,
      startHarnessAuth: "startHarnessAuth" as never,
      respondHarnessAuth: "respondHarnessAuth" as never,
      completeHarnessAuth: "completeHarnessAuth" as never,
      cancelHarnessAuth: "cancelHarnessAuth" as never,
    },
  };
});
vi.mock(import("../../state/terminal"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    terminalEnvironment: {
      ...actual.terminalEnvironment,
      open: "openTerminal",
      write: "writeTerminal",
      close: "closeTerminal",
    } as never,
  };
});
vi.mock(import("../ThreadTerminalDrawer"), async (original) => ({
  ...(await original()),
  TerminalViewport: () => <div />,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: string) =>
    typeof command === "string"
      ? state[command as keyof typeof state]
      : vi.fn().mockResolvedValue(AsyncResult.success(undefined))) as never,
}));

const primaryId = EnvironmentId.make("primary");
const CAN_SET_UP = { canInstall: true, canAuthenticate: true } as const;
const NO_CHATGPT_CONNECTION = /Sign in with ChatGPT|Continue with ChatGPT|ChatGPT account|sharing/i;

function agent(
  id: "claudeAgent" | "codex" | "antigravity",
  displayName: string,
  overrides: Partial<ServerHarness> = {},
): ServerHarness {
  return {
    instanceId: HarnessInstanceId.make(id),
    driver: HarnessDriverKind.make(id),
    displayName,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    setup: CAN_SET_UP,
    ...overrides,
  };
}
const notInstalled = { installed: false, status: "error", auth: { status: "unknown" } } as const;
const signedOut = { status: "error", auth: { status: "unauthenticated" } } as const;
const chatGptPaths = { runtimePaths: { homePath: "/home/me/.codex", shadowHomePath: null } };

function install(overrides: Partial<HarnessInstallState>): HarnessInstallState {
  return {
    driver: HarnessDriverKind.make("codex"),
    operationId: "install",
    phase: "downloading",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: null,
    ...overrides,
  };
}

function signIn(instanceId: string, overrides: Partial<HarnessAuthState>): HarnessAuthState {
  return {
    instanceId: HarnessInstanceId.make(instanceId),
    phase: "waiting",
    flowId: `${instanceId}-flow`,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    methods: [],
    ...overrides,
  };
}

const setHarnesses = (harnesses: ReadonlyArray<ServerHarness>) =>
  appAtomRegistry.set(state.harnesses as Atom.Writable<ReadonlyArray<ServerHarness>>, harnesses);
const setInstall = (instanceId: string, value: HarnessInstallState) =>
  appAtomRegistry.set(
    liveAtom(state.installs, instanceId) as Live<HarnessInstallState>,
    AsyncResult.success(value),
  );
const setAuth = (instanceId: string, value: HarnessAuthState) =>
  appAtomRegistry.set(
    liveAtom(state.auths, instanceId) as Live<HarnessAuthState>,
    AsyncResult.success(value),
  );

function pageText() {
  return document.body.textContent ?? "";
}

function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(
    (element) =>
      element.textContent?.trim() === label || element.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

function screenInput(label: string) {
  const found = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!found) throw new Error(`Missing input: ${label}`);
  return found;
}

async function click(label: string) {
  const target = button(label);
  expect(target.disabled).toBe(false);
  await act(async () => target.click());
}

// The mocked modules read `state`, so every test starts by replacing all of it.
// Antigravity is off until turned on; these computers have it on unless a test says otherwise.
const ANTIGRAVITY_ON = {
  [HarnessInstanceId.make("antigravity")]: {
    driver: HarnessDriverKind.make("antigravity"),
    enabled: true,
  },
};

function setup(harnesses: ReadonlyArray<ServerHarness>, harnessInstances: object = ANTIGRAVITY_ON) {
  const session: AuthSessionState = {
    authenticated: true,
    scopes: [
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
      AuthHarnessesManageScope,
      AuthTerminalOperateScope,
    ],
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "xcode_session",
    },
  };
  state.session = Atom.make<SessionResult>(AsyncResult.success(session)).pipe(Atom.keepAlive);
  state.harnesses = Atom.make<ReadonlyArray<ServerHarness>>(harnesses).pipe(Atom.keepAlive);
  state.config = Atom.make({
    cwd: "/Users/dev",
    environment: { platform: { os: "darwin" } },
    keybindings: [],
    settings: { harnessInstances, projectSettingsOverrides: {} },
  }).pipe(Atom.keepAlive);
  state.installs.clear();
  state.auths.clear();
  const ok = AsyncResult.success(undefined);
  for (const command of [
    state.refreshHarnesses,
    state.mutateHarnessInstance,
    state.cancelHarnessInstall,
    state.respondHarnessAuth,
    state.completeHarnessAuth,
    state.cancelHarnessAuth,
    state.openTerminal,
    state.writeTerminal,
    state.closeTerminal,
  ]) {
    command.mockReset().mockResolvedValue(ok);
  }
  state.startHarnessInstall
    .mockReset()
    .mockImplementation(async ({ input }: { input: { instanceId: string } }) => {
      const started = install({ operationId: `${input.instanceId}-install` });
      setInstall(input.instanceId, started);
      return AsyncResult.success(started);
    });
  state.startHarnessAuth.mockReset();
  state.openExternal.mockReset().mockResolvedValue(undefined);
}

// Each sign-in starts with the interaction the test gives that agent.
function signInsStartWith(interactions: Record<string, Partial<HarnessAuthState>>) {
  state.startHarnessAuth.mockImplementation(
    async ({ input }: { input: { instanceId: string } }) => {
      const started = signIn(input.instanceId, interactions[input.instanceId] ?? {});
      setAuth(input.instanceId, started);
      return AsyncResult.success(started);
    },
  );
}

async function mountWelcome() {
  return render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <WelcomePage environmentId={primaryId} onDone={() => {}} />
    </RegistryContext.Provider>,
  );
}

const claudeBrowser = (acceptsCallback: boolean): Partial<HarnessAuthState> => ({
  methods: [
    { id: "claudeai", name: "Claude subscription", description: null, type: "agent" },
    { id: "console", name: "Anthropic Console", description: null, type: "agent" },
    { id: "sso", name: "Single sign-on", description: null, type: "agent" },
  ],
  interaction: {
    type: "browser",
    id: "browser",
    url: "https://claude.ai/oauth/authorize?code=true",
    requiresConsent: false,
    acceptsCallback,
  },
});
const codexDeviceCode: Partial<HarnessAuthState> = {
  interaction: {
    type: "deviceCode",
    id: "device",
    url: "https://auth.openai.com/codex/device",
    userCode: "K7QF-2MXD",
  },
};

it("starts with three closed rows, then installs every agent at once and opens the first", async () => {
  setup([
    agent("antigravity", "Antigravity", notInstalled),
    agent("codex", "Codex", notInstalled),
    agent("claudeAgent", "Claude Code", notInstalled),
  ]);
  await using _screen = await mountWelcome();

  expect(pageText()).toContain("Set up your agents. Install, sign in, paste a code.");
  const names = [...document.querySelectorAll("span.font-medium")].map((node) => node.textContent);
  expect(names.slice(0, 3)).toEqual(["Claude Code", "Codex", "Antigravity"]);
  // Projects wait for an agent.
  expect(pageText()).toContain("Projects · after your first agent is ready");
  expect(pageText()).not.toContain("Bring in your projects");
  expect(state.startHarnessInstall).not.toHaveBeenCalled();

  await click("Set up all");
  await vi.waitFor(() => expect(state.startHarnessInstall).toHaveBeenCalledTimes(3));
  expect(pageText()).toContain("Install Claude Code");
  expect(pageText()).toContain("Step 1 of 2");
  await act(async () => {
    setInstall(
      "codex",
      install({ operationId: "codex-install", downloadedBytes: 96e6, totalBytes: 160e6 }),
    );
  });
  // Codex waits its turn, and its row still shows its install.
  expect(pageText()).toContain("Installing · 96 of 160 MB");
  await click("Show command");
  expect(pageText()).toContain("curl -fsSL https://claude.ai/install.sh | bash");
  expect(pageText()).not.toMatch(NO_CHATGPT_CONNECTION);
});

it("signs in to Claude Code with a pasted code, opening claude.ai only when asked", async () => {
  setup([
    agent("claudeAgent", "Claude Code", signedOut),
    agent("codex", "Codex", notInstalled),
    agent("antigravity", "Antigravity", notInstalled),
  ]);
  signInsStartWith({ claudeAgent: claudeBrowser(true) });
  await using _screen = await mountWelcome();

  await click("Set up Claude Code");
  await vi.waitFor(() => expect(state.startHarnessAuth).toHaveBeenCalledOnce());
  expect(state.startHarnessAuth.mock.calls[0]![0].input).toEqual({
    instanceId: "claudeAgent",
    callbackMode: "client",
  });
  await vi.waitFor(() => expect(pageText()).toContain("Step 2 of 3"));
  expect(pageText()).toContain("Installed · 1.0.0");
  expect(pageText()).toContain("This opens claude.ai in a new tab.");
  expect(state.openExternal).not.toHaveBeenCalled();
  expect(state.startHarnessInstall).not.toHaveBeenCalled();

  await click("Open claude.ai");
  expect(state.openExternal).toHaveBeenCalledWith("https://claude.ai/oauth/authorize?code=true");
  expect(pageText()).toContain("claude.ai opened");
  expect(pageText()).toContain("Step 3 of 3");
  await userEvent.type(screenInput("Code from claude.ai"), "pasted-code#state");
  await click("Finish");
  expect(state.completeHarnessAuth).toHaveBeenCalledWith({
    environmentId: primaryId,
    input: {
      instanceId: "claudeAgent",
      flowId: "claudeAgent-flow",
      callbackUrl: "pasted-code#state",
    },
  });

  await act(async () => {
    setAuth("claudeAgent", signIn("claudeAgent", { phase: "succeeded" }));
    setHarnesses([
      agent("claudeAgent", "Claude Code", { auth: { status: "authenticated", label: "Max plan" } }),
      agent("codex", "Codex", notInstalled),
      agent("antigravity", "Antigravity", notInstalled),
    ]);
  });
  expect(pageText()).toContain("You're set. 1 agent ready.");
  expect(pageText()).toContain("Max plan");
  // Projects open once an agent is ready.
  expect(pageText()).toContain("Bring in your projects");
  expect(state.openExternal).toHaveBeenCalledOnce();
});

it("offers a copyable sign-in link when the browser blocks the pop-up", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  signInsStartWith({ claudeAgent: claudeBrowser(true) });
  state.openExternal.mockImplementation(createLocalApi().shell.openExternal);
  await using _screen = await mountWelcome();
  using _blockedPopup = vi.spyOn(window, "open").mockReturnValue(null);
  using writeText = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new Error("Denied."));
  using _execCommand = vi.spyOn(document, "execCommand").mockReturnValue(false);
  using copyFailed = vi.spyOn(console, "error").mockImplementation(() => {});

  await click("Set up Claude Code");
  await vi.waitFor(() => expect(pageText()).toContain("This opens claude.ai in a new tab."));
  await click("Open claude.ai");
  await vi.waitFor(() => expect(pageText()).toContain("Could not open the sign-in page."));
  await click("Copy link");
  await vi.waitFor(() => expect(copyFailed).toHaveBeenCalled());
  expect(document.querySelector('input[aria-label="Code from claude.ai"]')).toBeNull();

  writeText.mockResolvedValue(undefined);
  await click("Copy link");
  await vi.waitFor(() => screenInput("Code from claude.ai"));
  expect(writeText).toHaveBeenLastCalledWith("https://claude.ai/oauth/authorize?code=true");
  // The row still says what to do with the copied link.
  expect(pageText()).toContain("Copy the link and open it in your browser.");
  expect(pageText()).not.toContain("claude.ai opened");
});

it("opens the next agent once one is ready: a device code for Codex", async () => {
  setup([
    agent("claudeAgent", "Claude Code", signedOut),
    agent("codex", "Codex", signedOut),
    agent("antigravity", "Antigravity"),
  ]);
  signInsStartWith({ claudeAgent: claudeBrowser(true), codex: codexDeviceCode });
  await using _screen = await mountWelcome();

  await click("Set up all");
  await vi.waitFor(() => expect(pageText()).toContain("Sign in at claude.ai"));
  expect(pageText()).toContain("Installed · up next");
  expect(state.startHarnessAuth).toHaveBeenCalledOnce();

  await act(async () => {
    setAuth("claudeAgent", signIn("claudeAgent", { phase: "succeeded" }));
    setHarnesses([
      agent("claudeAgent", "Claude Code"),
      agent("codex", "Codex", signedOut),
      agent("antigravity", "Antigravity"),
    ]);
  });
  await vi.waitFor(() => expect(state.startHarnessAuth).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(pageText()).toContain("K7QF-2MXD"));
  expect(pageText()).toContain("Copy your code");
  await click("Copy code");
  expect(pageText()).toContain("Enter it at auth.openai.com");
  expect(pageText()).toContain(
    "First time? Turn on device code sign-in in ChatGPT security settings.",
  );
  expect(state.openExternal).not.toHaveBeenCalled();
  await click("Open auth.openai.com");
  expect(state.openExternal).toHaveBeenCalledWith("https://auth.openai.com/codex/device");
  expect(pageText()).toContain("This page updates when you are done.");
  expect(pageText()).not.toMatch(NO_CHATGPT_CONNECTION);
});

it("has two steps when the sign-in page finishes the sign-in on this machine", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  signInsStartWith({ claudeAgent: claudeBrowser(false) });
  await using _screen = await mountWelcome();

  await click("Set up Claude Code");
  await vi.waitFor(() => expect(pageText()).toContain("Step 2 of 2"));
  expect(pageText()).not.toContain("Paste the code");
  await click("Open claude.ai");
  expect(pageText()).toContain("Finish signing in at claude.ai.");
});

it("shows why an install failed and tries again on Retry", async () => {
  setup([agent("claudeAgent", "Claude Code", notInstalled), agent("codex", "Codex")]);
  await using _screen = await mountWelcome();

  await click("Set up Claude Code");
  await vi.waitFor(() => expect(state.startHarnessInstall).toHaveBeenCalledOnce());
  await act(async () =>
    setInstall(
      "claudeAgent",
      install({ operationId: "claudeAgent-install", phase: "failed", message: "No network." }),
    ),
  );
  await vi.waitFor(() => expect(pageText()).toContain("No network."));
  await click("Retry");
  await vi.waitFor(() => expect(state.startHarnessInstall).toHaveBeenCalledTimes(2));
});

it("offers the server's other sign-in methods and a terminal, and restarts with the one picked", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  signInsStartWith({ claudeAgent: claudeBrowser(true) });
  await using _screen = await mountWelcome();

  await click("Set up Claude Code");
  await vi.waitFor(() => expect(pageText()).toContain("Sign in at claude.ai"));
  expect(pageText()).not.toContain("Anthropic Console");
  await click("Other ways to sign in");
  button("Single sign-on");
  button("Use a terminal");
  await click("Anthropic Console");
  await vi.waitFor(() => expect(state.startHarnessAuth).toHaveBeenCalledTimes(2));
  expect(state.cancelHarnessAuth).toHaveBeenCalledOnce();
  expect(state.startHarnessAuth.mock.calls[1]![0].input.methodId).toBe("console");
});

it("stops a sign-in that was still starting when setup is cancelled", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  const started = Promise.withResolvers<unknown>();
  state.startHarnessAuth.mockReturnValue(started.promise);
  await using _screen = await mountWelcome();

  await click("Set up Claude Code");
  await vi.waitFor(() => expect(state.startHarnessAuth).toHaveBeenCalledOnce());
  await click("Cancel setup: Claude Code");
  expect(state.cancelHarnessAuth).not.toHaveBeenCalled();
  await act(async () => started.resolve(AsyncResult.success(signIn("claudeAgent", {}))));
  await vi.waitFor(() =>
    expect(state.cancelHarnessAuth).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { instanceId: "claudeAgent", flowId: "claudeAgent-flow" },
    }),
  );
});

it("keeps the sign-in a second Set up was given when the cancelled start answers late", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  state.startHarnessAuth.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  await using _screen = await mountWelcome();

  await click("Set up Claude Code");
  await vi.waitFor(() => expect(state.startHarnessAuth).toHaveBeenCalledOnce());
  await click("Cancel setup: Claude Code");
  await click("Set up Claude Code");
  await vi.waitFor(() => expect(state.startHarnessAuth).toHaveBeenCalledTimes(2));
  // The server gives the running flow to both starts.
  const flow = AsyncResult.success(signIn("claudeAgent", {}));
  await act(async () => first.resolve(flow));
  await act(async () => second.resolve(flow));
  expect(state.cancelHarnessAuth).not.toHaveBeenCalled();
});

it("stops an install that was still starting when setup is cancelled", async () => {
  setup([agent("claudeAgent", "Claude Code", notInstalled), agent("codex", "Codex")]);
  const started = Promise.withResolvers<unknown>();
  state.startHarnessInstall.mockReturnValueOnce(started.promise);
  await using _screen = await mountWelcome();

  await click("Set up Claude Code");
  await vi.waitFor(() => expect(state.startHarnessInstall).toHaveBeenCalledOnce());
  await click("Cancel setup: Claude Code");
  expect(state.cancelHarnessInstall).not.toHaveBeenCalled();
  await act(async () =>
    started.resolve(AsyncResult.success(install({ operationId: "claudeAgent-install" }))),
  );
  await vi.waitFor(() =>
    expect(state.cancelHarnessInstall).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { instanceId: "claudeAgent", operationId: "claudeAgent-install" },
    }),
  );
});

it("shows why an install could not start, and never treats or stops another instance's install as its own", async () => {
  setup([agent("codex", "Codex", notInstalled), agent("claudeAgent", "Claude Code")]);
  const busy = "Another Codex install is running on this computer. Try again when it finishes.";
  state.startHarnessInstall.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error(busy))));
  await using _screen = await mountWelcome();

  // The driver's install stream shows an install another Codex instance started.
  await act(async () => setInstall("codex", install({ operationId: "codex-work-install" })));
  expect(pageText()).not.toContain("Installing");
  await click("Set up Codex");
  await vi.waitFor(() => expect(pageText()).toContain(busy));
  expect(pageText()).not.toContain("Installing");
  button("Retry");
  await click("Cancel setup: Codex");
  await act(async () => {});
  expect(state.cancelHarnessInstall).not.toHaveBeenCalled();
});

it("leaves the install step when Antigravity's install stream goes back to its managed runtime", async () => {
  setup([agent("antigravity", "Antigravity", notInstalled), agent("claudeAgent", "Claude Code")]);
  signInsStartWith({});
  await using _screen = await mountWelcome();

  await click("Set up Antigravity");
  await vi.waitFor(() => expect(state.startHarnessInstall).toHaveBeenCalled());
  state.refreshHarnesses.mockClear();
  // The operation's own end never reaches the page: the stream shows the managed runtime again.
  await act(async () => setInstall("antigravity", install({ operationId: null, phase: "idle" })));
  await vi.waitFor(() => expect(state.refreshHarnesses).toHaveBeenCalled());
  expect(pageText()).not.toContain("Installing");
  expect(state.startHarnessAuth).not.toHaveBeenCalled();
  await act(async () =>
    setHarnesses([
      agent("antigravity", "Antigravity", signedOut),
      agent("claudeAgent", "Claude Code"),
    ]),
  );
  // The sign-in step is current: it starts by itself.
  await vi.waitFor(() =>
    expect(state.startHarnessAuth.mock.calls[0]?.[0].input.instanceId).toBe("antigravity"),
  );
});

it("keeps a sign-in handed to a terminal from starting again by itself", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex", signedOut)]);
  // Welcome reopens while a sign-in it started earlier still runs.
  setAuth("claudeAgent", signIn("claudeAgent", claudeBrowser(true)));
  await using _screen = await mountWelcome();

  await click("Set up Claude Code");
  await vi.waitFor(() => expect(pageText()).toContain("Sign in at claude.ai"));
  await click("Other ways to sign in");
  await click("Use a terminal");
  expect(state.cancelHarnessAuth).toHaveBeenCalledWith({
    environmentId: primaryId,
    input: { instanceId: "claudeAgent", flowId: "claudeAgent-flow" },
  });
  await act(async () => setAuth("claudeAgent", signIn("claudeAgent", { phase: "cancelled" })));
  await vi.waitFor(() => expect(pageText()).toContain("Sign-in stopped."));
  expect(state.startHarnessAuth).not.toHaveBeenCalled();
  button("Start again");
  // Set up all queues Codex behind it; Claude Code's sign-in still waits for a click.
  await click("Set up all");
  expect(pageText()).toContain("Sign-in stopped.");
  expect(state.startHarnessAuth).not.toHaveBeenCalled();
});

it("offers Set up again for a finished agent whose status changes, keeping the open one", async () => {
  setup([
    agent("claudeAgent", "Claude Code", signedOut),
    agent("codex", "Codex", signedOut),
    agent("antigravity", "Antigravity"),
  ]);
  signInsStartWith({ claudeAgent: claudeBrowser(true), codex: codexDeviceCode });
  await using _screen = await mountWelcome();

  await click("Set up all");
  await vi.waitFor(() => expect(pageText()).toContain("Sign in at claude.ai"));
  await act(async () =>
    setHarnesses([
      agent("claudeAgent", "Claude Code"),
      agent("codex", "Codex", signedOut),
      agent("antigravity", "Antigravity"),
    ]),
  );
  await vi.waitFor(() => expect(pageText()).toContain("K7QF-2MXD"));
  await act(async () =>
    setHarnesses([
      agent("claudeAgent", "Claude Code", signedOut),
      agent("codex", "Codex", signedOut),
      agent("antigravity", "Antigravity"),
    ]),
  );
  expect(pageText()).toContain("K7QF-2MXD");
  button("Set up Claude Code");
});

it("does not restart a sign-in with another method once setup is cancelled", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  signInsStartWith({ claudeAgent: claudeBrowser(true) });
  await using _screen = await mountWelcome();

  await click("Set up Claude Code");
  await vi.waitFor(() => expect(pageText()).toContain("Sign in at claude.ai"));
  const stopped = Promise.withResolvers<unknown>();
  state.cancelHarnessAuth.mockReturnValue(stopped.promise);
  await click("Other ways to sign in");
  await click("Anthropic Console");
  await click("Cancel setup: Claude Code");
  await act(async () => stopped.resolve(AsyncResult.success(undefined)));
  expect(state.startHarnessAuth).toHaveBeenCalledOnce();
});

it("signs in through the terminal on a server that cannot sign in for the user", async () => {
  setup([
    agent("claudeAgent", "Claude Code", { ...signedOut, setup: undefined }),
    agent("codex", "Codex"),
  ]);
  await using _screen = await mountWelcome();

  await click("Set up Claude Code");
  await click("Open terminal");
  await vi.waitFor(() => expect(state.writeTerminal).toHaveBeenCalledOnce());
  expect(state.writeTerminal.mock.calls[0]![0].input.data).toBe("claude auth login");
  expect(state.startHarnessAuth).not.toHaveBeenCalled();
});

it("keeps a signed-in ChatGPT account ready, and moves a signed-out one to the Codex CLI", async () => {
  const codexWork = HarnessInstanceId.make("codex-work");
  const managed = {
    [HarnessInstanceId.make("codex")]: {
      driver: HarnessDriverKind.make("codex"),
      config: { setupMode: "managed" },
    },
    [codexWork]: {
      driver: HarnessDriverKind.make("codex"),
      enabled: false,
      config: { setupMode: "managed" },
    },
  };
  setup(
    [agent("codex", "Codex", { auth: { status: "authenticated", label: "Pro plan" } })],
    managed,
  );
  {
    await using _screen = await mountWelcome();
    expect(pageText()).toContain("Pro plan");
    expect(pageText()).not.toMatch(NO_CHATGPT_CONNECTION);
  }

  setup(
    [
      agent("codex", "Codex", { ...signedOut, ...chatGptPaths }),
      agent("codex", "Codex Work", { ...signedOut, instanceId: codexWork }),
    ],
    managed,
  );
  await using _screen = await mountWelcome();
  await click("Set up Codex");
  await vi.waitFor(() => expect(state.mutateHarnessInstance).toHaveBeenCalledOnce());
  const saved = () =>
    state.mutateHarnessInstance.mock.lastCall![0].input.harnessInstanceMutation.instance;
  expect(saved().config).toMatchObject({ setupMode: "existing" });

  // Turn on only enables a second account; it keeps its ChatGPT account mode.
  await click("Add more agents");
  await click("Turn on: Codex Work");
  await vi.waitFor(() => expect(state.mutateHarnessInstance).toHaveBeenCalledTimes(2));
  expect(saved()).toMatchObject({ enabled: true, config: { setupMode: "managed" } });
});

it("follows the Codex CLI install after Set up moves a signed-out ChatGPT account to the CLI", async () => {
  type Instances = Record<string, { readonly config?: { readonly setupMode?: string } }>;
  type Config = { readonly settings: { readonly harnessInstances: Instances } };
  type Mutation = { readonly instanceId: string; readonly instance: Instances[string] };
  const codex = agent("codex", "Codex", { ...notInstalled, ...chatGptPaths });
  setup([codex, agent("claudeAgent", "Claude Code")], {
    [HarnessInstanceId.make("codex")]: {
      driver: HarnessDriverKind.make("codex"),
      config: { setupMode: "managed" },
    },
  });
  const config = state.config as Atom.Writable<Config>;
  state.mutateHarnessInstance.mockImplementation(
    async ({ input }: { input: { harnessInstanceMutation: Mutation } }) => {
      const { instanceId, instance } = input.harnessInstanceMutation;
      const current = appAtomRegistry.get(config);
      appAtomRegistry.set(config, {
        ...current,
        settings: {
          ...current.settings,
          harnessInstances: { ...current.settings.harnessInstances, [instanceId]: instance },
        },
      });
      return AsyncResult.success(undefined);
    },
  );
  // The server streams the installer of the mode the instance had when the page subscribed.
  const empty = () =>
    Atom.make(AsyncResult.success<HarnessInstallState | null>(null)).pipe(Atom.keepAlive);
  const managedStream = empty();
  const cliStream = empty();
  state.installs.set(
    "codex",
    Atom.make((get) =>
      get(
        appAtomRegistry.get(config).settings.harnessInstances.codex?.config?.setupMode === "managed"
          ? managedStream
          : cliStream,
      ),
    ).pipe(Atom.keepAlive),
  );
  state.startHarnessInstall.mockImplementation(async () => {
    const started = install({ operationId: "codex-install" });
    appAtomRegistry.set(cliStream, AsyncResult.success(started));
    return AsyncResult.success(started);
  });
  await using _screen = await mountWelcome();

  await click("Set up Codex");
  await vi.waitFor(() => expect(state.startHarnessInstall).toHaveBeenCalledOnce());
  state.refreshHarnesses.mockClear();
  await act(async () =>
    appAtomRegistry.set(
      cliStream,
      AsyncResult.success(install({ operationId: "codex-install", phase: "succeeded" })),
    ),
  );
  await vi.waitFor(() =>
    expect(state.refreshHarnesses).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { instanceId: "codex" },
    }),
  );
  expect(pageText()).not.toContain("Installing");
});
