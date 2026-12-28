import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@xcode/shared/keybindings";
import { DEFAULT_CLIENT_SETTINGS } from "@xcode/contracts/settings";
import {
  EnvironmentId,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  type ServerHarness,
} from "@xcode/contracts";
import { scopeProjectRef } from "@xcode/client-runtime/environment";
import type { EnvironmentProject } from "@xcode/client-runtime/state/shell";
import { act, render, stubGlobal } from "../../test/render";
import { CommandPalette } from "./CommandPaletteHost";
import { openCommandPalette, pickFileInCommandPalette } from "../commandPaletteBus";
import { toastManager } from "./ui/toast";
import { DraftId } from "../composerDraftStore";
import { primaryServerKeybindingsAtom } from "../state/server";
import { filesystemEnvironment } from "../state/filesystem";
import { projectEnvironment } from "../state/projects";
import { sourceControlEnvironment } from "../state/sourceControl";

const createdProject = {
  _tag: "Success",
  value: { projectId: "project-created", workspaceRoot: "/workspace/new-project" },
} as const;

const scopes = vi.hoisted(() => ({
  denied: undefined as string | undefined,
  sourceControl: undefined as unknown,
  browseListing: undefined as unknown,
  browseAtoms: new Set<unknown>(),
  browseTargets: [] as Array<{ readonly environmentId: unknown; readonly input: unknown }>,
  isBrowsePending: false,
  lookupRepository: vi.fn(),
  hasRemote: false,
  projects: [] as EnvironmentProject[],
  remoteHarnesses: [] as ServerHarness[],
  browse: vi.fn().mockResolvedValue({ _tag: "Success", value: { entries: [] } }),
  moveWorkspace: vi.fn().mockResolvedValue({ _tag: "Success" }),
  createNewProject: vi.fn<() => Promise<typeof createdProject>>(),
  openDraft: vi.fn<(projectRef?: ReturnType<typeof scopeProjectRef>) => Promise<void>>(),
  addProject:
    vi.fn<
      (command?: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly projectId: ProjectId; readonly workspaceRoot: string };
      }) => Promise<{ _tag: "Success"; value: Partial<EnvironmentProject> }>
    >(),
  waitForProject: vi.fn<() => Promise<EnvironmentProject | undefined>>(),
}));
const setup = (
  deniedScope?: string,
  sourceControl?: unknown,
  browse?: unknown,
  isBrowsePending = false,
) => {
  scopes.denied = deniedScope;
  scopes.sourceControl = sourceControl;
  scopes.browseListing = browse;
  scopes.browseTargets = [];
  scopes.hasRemote = false;
  scopes.projects = [];
  scopes.remoteHarnesses = [];
  scopes.browse.mockClear();
  scopes.moveWorkspace.mockClear();
  scopes.createNewProject.mockReset().mockResolvedValue(createdProject);
  scopes.openDraft.mockReset().mockResolvedValue(undefined);
  scopes.addProject.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { id: ProjectId.make("project-cloned") },
  });
  scopes.isBrowsePending = isBrowsePending;
  scopes.waitForProject.mockReset().mockResolvedValue(undefined);
};

vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) =>
    atom === primaryServerKeybindingsAtom ? DEFAULT_RESOLVED_KEYBINDINGS : [],
}));
vi.mock("./ProjectFavicon", async (original) => ({
  ...(await original<typeof import("./ProjectFavicon")>()),
  ProjectFavicon: () => null,
}));
vi.mock("../hooks/useTheme", async (original) => ({
  ...(await original<typeof import("../hooks/useTheme")>()),
  useRenderedAppearance: () => "light",
  useTheme: () => ({ theme: "grove", resolvedTheme: "light", appearanceMode: "light" }),
}));
vi.mock("../hooks/useCustomThemes", () => ({ useCustomThemes: () => [] }));
vi.mock("../hooks/useEnvironmentTheme", () => ({ useEnvironmentThemeDefinitions: () => [] }));
vi.mock("../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../hooks/useSettings")>()),
  useClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  useUpdateEnvironmentSettings: () => () => undefined,
}));
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchEnvironmentId: () => null,
    scratchWorkspaceRootFor: () => null,
  }),
}));
vi.mock("../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    handleNewThread: scopes.openDraft,
  }),
  useNewThreadHandler: () => async () => undefined,
}));
vi.mock("../hooks/useOpenPanelPullRequestUrl", () => ({ useOpenPanelPullRequestUrl: () => null }));
vi.mock("../connection/useDesktopLocalBootstraps", () => ({ useDesktopLocalBootstraps: () => [] }));
vi.mock("../state/use-atom-command", () => ({
  // The add-project destination step starts a clone and follows its project id.
  useAtomCommand: (command: unknown) =>
    command === projectEnvironment.createNew
      ? scopes.createNewProject
      : command === projectEnvironment.create
        ? scopes.addProject
        : command === projectEnvironment.moveThreadWorkspace
          ? scopes.moveWorkspace
          : async () => ({ _tag: "Success", value: { projectId: "project-cloned" } }),
}));
vi.mock("../state/use-atom-query-runner", () => ({
  // Doubles as the add-project folder scan, which finds nothing to track.
  useAtomQueryRunner: (family: unknown) =>
    family === sourceControlEnvironment.repository ? scopes.lookupRepository : scopes.browse,
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "local",
        label: "Local",
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: {
          environment: { platform: { os: "linux" }, capabilities: { projectCloneTracking: true } },
          settings: { addProjectBaseDirectory: "/workspace/" },
          newProjectsRoot: "/workspace/",
          harnesses: [],
        },
      },
      ...(scopes.hasRemote
        ? [
            {
              environmentId: "remote",
              label: "Build machine",
              connection: { phase: "connected" },
              entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
              serverConfig: {
                environment: { platform: { os: "linux" }, capabilities: {} },
                settings: { addProjectBaseDirectory: "/remote/" },
                harnesses: scopes.remoteHarnesses,
              },
            },
          ]
        : []),
    ],
  }),
  usePrimaryEnvironmentId: () => "local",
  useEnvironmentHarnesses: () =>
    new Map([
      ["local", []],
      ["remote", scopes.remoteHarnesses],
    ]),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => scopes.projects,
  usePaletteThreadShells: () => [],
  readVisibleThreadShells: () => [],
  useHiddenThreadKeys: () => new Set(),
  useAnyEnvironmentHiding: () => false,
  useEnvironmentThreadRefs: () => [],
  useServerConfigs: () => new Map(),
  useProjectOrganizationEnvironmentIds: () => new Set(),
  waitForProject: scopes.waitForProject,
}));
vi.mock("../state/queries", async (original) => ({
  ...(await original<typeof import("../state/queries")>()),
  useThreadSearch: (_environmentIds: unknown, query: string) => ({
    matches: [],
    query,
    isPending: false,
    isSettled: true,
    failed: false,
  }),
}));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  useEnvironmentScope: (_environmentId: unknown, scope: string) => scope !== scopes.denied,
  readEnvironmentScope: () => true,
}));
vi.mock("../state/filesystem", async (original) => {
  const actual = await original<typeof import("../state/filesystem")>();
  const browse = actual.filesystemEnvironment.browse;
  return {
    ...actual,
    filesystemEnvironment: {
      ...actual.filesystemEnvironment,
      // Marks browse queries so the query mock below can answer them with `scopes.browseListing`.
      browse: Object.assign((target: Parameters<typeof browse>[0]) => {
        scopes.browseTargets.push(target);
        const atom = browse(target);
        scopes.browseAtoms.add(atom);
        return atom;
      }, browse),
    },
    useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
  };
});
vi.mock("../state/query", async (original) => ({
  ...(await original<typeof import("../state/query")>()),
  useEnvironmentQuery: (atom: unknown) => {
    const remoteBrowse = (partialPath: string) =>
      filesystemEnvironment.browse({
        environmentId: EnvironmentId.make("remote"),
        input: { partialPath },
      });
    const data =
      scopes.hasRemote && atom === remoteBrowse("/remote/")
        ? { parentPath: "/remote", entries: [{ name: "app", fullPath: "/remote/app" }] }
        : scopes.hasRemote && atom === remoteBrowse("/remote/app/")
          ? { parentPath: "/remote/app", entries: [] }
          : scopes.browseListing !== undefined && scopes.browseAtoms.has(atom)
            ? scopes.browseListing
            : scopes.sourceControl;
    return { data, isLoading: false, isPending: scopes.isBrowsePending };
  },
}));
vi.mock("./settings/useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => [],
}));

describe("pick-file", () => {
  const environmentId = EnvironmentId.make("env-files");
  const listing = {
    parentPath: "/home/user/captures",
    entries: [
      { name: "old", fullPath: "/home/user/captures/old", kind: "directory" },
      { name: "session.mitm", fullPath: "/home/user/captures/session.mitm", kind: "file" },
    ],
  };

  it.each([
    { how: "clicking it", choose: () => page.getByText("session.mitm", { exact: true }).click() },
    {
      how: "typing its path and pressing Enter",
      choose: async () => {
        await page.getByRole("combobox").fill("~/captures/session.mitm");
        await userEvent.keyboard("{Enter}");
      },
    },
  ])("lists files and resolves with the one chosen by $how", async ({ choose }) => {
    setup(undefined, undefined, listing);
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    let picked: Promise<string | null> = Promise.resolve(null);
    await act(() => {
      picked = pickFileInCommandPalette(environmentId);
    });
    await expect.element(page.getByRole("combobox")).toHaveValue("~/");
    await expect.element(page.getByText("old", { exact: true })).toBeInTheDocument();
    // Picking a file never adds a project.
    await expect.element(page.getByRole("button", { name: /Add/ })).not.toBeInTheDocument();
    await choose();
    await expect(picked).resolves.toBe("/home/user/captures/session.mitm");
    await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
    expect(scopes.browseTargets).toContainEqual({
      environmentId,
      input: expect.objectContaining({ includeFiles: true }),
    });
  });

  it("offers nothing outside the pick, so it never browses another environment", async () => {
    setup(undefined, undefined, listing);
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => {
      void pickFileInCommandPalette(environmentId);
    });
    await expect.element(page.getByRole("combobox")).toHaveValue("~/");
    await page.getByRole("combobox").fill("add project");
    await expect.element(page.getByText("Add project", { exact: true })).not.toBeInTheDocument();
    expect(scopes.browseTargets.map((target) => target.environmentId)).toEqual(
      scopes.browseTargets.map(() => environmentId),
    );
  });

  it("a second pick ends the first unpicked and takes the user's choice itself", async () => {
    setup(undefined, undefined, listing);
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    let first: Promise<string | null> = Promise.resolve("unset");
    let second: Promise<string | null> = Promise.resolve("unset");
    await act(() => {
      first = pickFileInCommandPalette(environmentId);
    });
    await act(() => {
      second = pickFileInCommandPalette(environmentId);
    });
    await expect(first).resolves.toBeNull();
    await page.getByText("session.mitm", { exact: true }).click();
    await expect(second).resolves.toBe("/home/user/captures/session.mitm");
  });

  it.each([
    { how: "pressing Escape", leave: () => userEvent.keyboard("{Escape}") },
    // Leaving the pick view must not strand the pick in the root palette on another environment.
    { how: "clearing the path", leave: () => page.getByRole("combobox").fill("") },
  ])("closes unpicked on $how", async ({ leave }) => {
    setup(undefined, undefined, listing);
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    let picked: Promise<string | null> = Promise.resolve("unset");
    await act(() => {
      picked = pickFileInCommandPalette(environmentId);
    });
    await expect.element(page.getByRole("combobox")).toHaveValue("~/");
    await leave();
    await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
    await expect(picked).resolves.toBeNull();
  });
});

async function submitProjectAdd(source: string, input: string, draftId?: DraftId) {
  await act(() => openCommandPalette({ open: "add-project", ...(draftId && { draftId }) }));
  await page.getByText(source, { exact: true }).click();
  await page.getByRole("combobox").fill(input);
  await userEvent.keyboard("{Enter}");
}

const environmentId = EnvironmentId.make("local");

it("rejects a picked POSIX folder whose name ends in a space instead of adding its sibling", async () => {
  setup();
  scopes.projects = [
    {
      id: ProjectId.make("demo"),
      environmentId,
      title: "demo",
      workspaceRoot: "/workspace/demo",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-12-13T00:00:00.000Z",
      updatedAt: "2026-12-13T00:00:00.000Z",
    },
  ];
  using _bridge = stubGlobal("desktopBridge", {
    getWslState: async () => null,
    pickFolder: async () => "/workspace/demo ",
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  using toast = vi.spyOn(toastManager, "add");
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("Local folder", { exact: true }).click();
  await act(() =>
    (page.getByRole("button", { name: /Open in/ }).element() as HTMLButtonElement).click(),
  );

  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        description:
          "This folder's name ends in whitespace, which project paths cannot keep. Rename the folder, then choose it again.",
      }),
    ),
  );
  expect(scopes.addProject).not.toHaveBeenCalled();
  expect(scopes.openDraft).not.toHaveBeenCalled();
});

it.each([
  {
    submits: ["next", "right"],
    replies: [
      ["next", 0],
      ["right", 1],
    ],
    opens: "right",
  },
] as const)("opens only the newest folder when replies arrive %j", async (row) => {
  setup();
  const pending = new Map<string, PromiseWithResolvers<void>>();
  scopes.addProject.mockImplementation(async (command) => {
    if (!command) throw new Error("Missing create command");
    const reply = Promise.withResolvers<void>();
    pending.set(command.input.workspaceRoot, reply);
    await reply.promise;
    return { _tag: "Success", value: { id: command.input.projectId } };
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  const [first, ...rest] = row.submits;
  await submitProjectAdd("Local folder", `/workspace/${first}`);
  for (const name of rest) {
    await page.getByRole("combobox").fill(`/workspace/${name}`);
    await userEvent.keyboard("{Enter}");
  }
  for (const [name, opens] of row.replies) {
    await act(async () => {
      const reply = pending.get(`/workspace/${name}`);
      reply?.resolve();
      await reply?.promise;
    });
    expect(scopes.openDraft).toHaveBeenCalledTimes(opens);
  }
  const creates = scopes.addProject.mock.calls.map(([command]) => command);
  expect(creates.map((command) => [command?.environmentId, command?.input.workspaceRoot])).toEqual([
    [environmentId, "/workspace/next"],
    [environmentId, "/workspace/right"],
  ]);
  const opened = creates.find(
    (command) => command?.input.workspaceRoot === `/workspace/${row.opens}`,
  );
  expect(scopes.openDraft).toHaveBeenLastCalledWith(
    expect.objectContaining({ environmentId, projectId: opened?.input.projectId }),
  );
});

it("starts a grouped project's thread on the checkout whose machine has a usable provider", async () => {
  setup();
  scopes.hasRemote = true;
  scopes.remoteHarnesses = [
    {
      instanceId: HarnessInstanceId.make("codex"),
      driver: HarnessDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-13T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    },
  ];
  const checkout = {
    id: ProjectId.make("demo-local"),
    environmentId,
    title: "demo",
    workspaceRoot: "/workspace/demo",
    repositoryIdentity: {
      canonicalKey: "github.com/example/demo",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/example/demo.git",
      },
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-12-13T00:00:00.000Z",
    updatedAt: "2026-12-13T00:00:00.000Z",
  } satisfies EnvironmentProject;
  const usable = {
    ...checkout,
    id: ProjectId.make("demo-remote"),
    environmentId: EnvironmentId.make("remote"),
    workspaceRoot: "/remote/demo",
  };
  scopes.projects = [checkout, usable];
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "new-thread-in" }));
  await page.getByRole("option", { name: /demo/ }).click();

  await vi.waitFor(() => expect(scopes.openDraft).toHaveBeenCalledOnce());
  expect(scopes.openDraft).toHaveBeenCalledWith(scopeProjectRef(usable.environmentId, usable.id));
});
