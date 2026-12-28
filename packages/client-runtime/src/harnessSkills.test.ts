import {
  EnvironmentId,
  HarnessDriverKind,
  HarnessInstanceId,
  type ServerHarness,
} from "@xcode/contracts";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createHarnessWorkspaceSnapshotRefreshAtomFamily,
  dedupeSlashMenuItems,
  getHarnessSkillsForSlashMenu,
  getHarnessSlashCommandsForSlashMenu,
  harnessSkillInstructions,
  isHarnessWorkspaceSnapshotScanning,
  resolveHarnessMentionSkillsForCwd,
  resolveHarnessSkillsForCwd,
  resolveHarnessSlashCommandsForCwd,
  resolveHarnessesForCwd,
} from "./harnessSkills.ts";

const harness = {
  instanceId: HarnessInstanceId.make("codex"),
  driver: HarnessDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [{ name: "global" }],
  skills: [{ name: "global", path: "/global/SKILL.md", enabled: true }],
  workspaceSnapshots: [
    {
      cwd: "/workspace/project-a",
      checkedAt: "2026-01-01T00:01:00.000Z",
      slashCommands: [{ name: "project" }],
      skills: [{ name: "project", path: "/workspace/project-a/SKILL.md", enabled: true }],
    },
  ],
} satisfies ServerHarness;

describe("harnessSkillInstructions", () => {
  it.each([
    [
      "---\nname: verify\ndescription: Verification reminder\n---\nRun the relevant checks.\n",
      "Run the relevant checks.",
    ],
    ["\uFEFF---\r\nname: verify\r\n...\r\nRead the diff.\r\n", "Read the diff."],
    ["Read the diff.\n\n---\n\nRun checks.", "Read the diff.\n\n---\n\nRun checks."],
    ["---\nname: empty\n---\n", null],
  ])("inserts the instruction body from %j", (contents, expected) => {
    expect(harnessSkillInstructions({ contents: contents!, truncated: false })).toBe(expected);
  });

  it("refuses missing or partial instructions", () => {
    expect(harnessSkillInstructions({ contents: "partial", truncated: true })).toBeNull();
    expect(harnessSkillInstructions({ contents: "", truncated: false, exists: false })).toBeNull();
  });
});

describe("getHarnessSkillsForSlashMenu", () => {
  it("keeps an enabled skill when a disabled duplicate appears first", () => {
    const enabledSkill = {
      name: "babysit-pr",
      path: "/Users/matt/.agents/skills/babysit-pr/SKILL.md",
      enabled: true,
    };
    const skills = [
      {
        name: "babysit-pr",
        path: "/Users/matt/.codex/skills/babysit-pr/SKILL.md",
        enabled: false,
      },
      enabledSkill,
    ];

    expect(getHarnessSkillsForSlashMenu(skills, true)).toEqual([enabledSkill]);
  });
});

describe("getHarnessSlashCommandsForSlashMenu", () => {
  // Claude Code reports each user-invocable skill both as a skill and as a native command.
  const skills = [
    { name: "pstack:bro", path: "/plugins/pstack/skills/bro/SKILL.md", enabled: true },
  ];
  const slashCommands = [{ name: "pstack:bro", description: "(pstack) bro" }, { name: "compact" }];

  it("hides a skill's same-named command when skills are hidden from the slash menu", () => {
    expect(getHarnessSkillsForSlashMenu(skills, false)).toEqual([]);
    expect(
      getHarnessSlashCommandsForSlashMenu(
        slashCommands,
        skills,
        HarnessDriverKind.make("claudeAgent"),
        false,
      ),
    ).toEqual([{ name: "compact" }]);
  });

  it("keeps the first of two commands with one name, which Pi runs", () => {
    const extension = { name: "review", description: "from an extension" };
    const template = { name: "review", description: "from a prompt template" };

    expect(
      getHarnessSlashCommandsForSlashMenu([extension, template], [], HarnessDriverKind.make("pi")),
    ).toEqual([extension]);
  });

  it("prefers a matching native Antigravity command and keeps the skill as a fallback", () => {
    const driver = HarnessDriverKind.make("antigravity");
    const skill = { name: "review", path: "/review/SKILL.md", enabled: true };
    const command = { name: "Review" };
    const skillItem = { type: "skill", skill };
    const commandItem = { type: "harness-slash-command", command };

    expect(getHarnessSlashCommandsForSlashMenu([command], [skill], driver)).toEqual([command]);
    expect(dedupeSlashMenuItems([skillItem, commandItem])).toEqual([commandItem]);
    expect(dedupeSlashMenuItems([skillItem])).toEqual([skillItem]);
    expect(getHarnessSlashCommandsForSlashMenu([command], [skill], driver, false)).toEqual([]);
  });
});

describe("workspace provider snapshots", () => {
  it("uses the cwd snapshot after a provider session has populated it", () => {
    expect(resolveHarnessSkillsForCwd(harness, "/workspace/project-a")).toEqual([
      { name: "project", path: "/workspace/project-a/SKILL.md", enabled: true },
    ]);
    expect(resolveHarnessSlashCommandsForCwd(harness, "/workspace/project-a")).toEqual([
      { name: "project" },
    ]);
  });

  it("links sent messages by retained name until the folder's own scan answers", () => {
    const retained = [
      {
        instanceId: harness.instanceId,
        checkedAt: "2026-01-01T00:02:00.000Z",
        skills: [{ name: "land" }],
      },
    ];
    const perFolder = { ...harness, skills: [] } satisfies ServerHarness;

    // The name alone: another folder's file and description may not be this folder's.
    expect(resolveHarnessMentionSkillsForCwd(perFolder, "/workspace/project-b", retained)).toEqual([
      { name: "land" },
    ]);
    expect(resolveHarnessSkillsForCwd(perFolder, "/workspace/project-b")).toEqual([]);
    expect(resolveHarnessMentionSkillsForCwd(perFolder, "/workspace/project-a", retained)).toBe(
      harness.workspaceSnapshots[0]?.skills,
    );
    expect(resolveHarnessMentionSkillsForCwd(harness, "/workspace/project-b", retained)).toBe(
      harness.skills,
    );
  });

  it("keeps the machine snapshot before this cwd has a provider snapshot", () => {
    expect(resolveHarnessSkillsForCwd(harness, "/workspace/project-b")).toEqual(harness.skills);
    expect(resolveHarnessSlashCommandsForCwd(harness, null)).toEqual(harness.slashCommands);
  });

  it("lists a project's own models only for that project", () => {
    const projectModel = {
      slug: "uni/medium-gpt",
      name: "Medium GPT",
      provider: "test",
      isCustom: false,
      capabilities: null,
    } satisfies ServerHarness["models"][number];
    const withProjectModels = {
      ...harness,
      workspaceSnapshots: harness.workspaceSnapshots.map((snapshot) => ({
        ...snapshot,
        models: [projectModel],
      })),
    } satisfies ServerHarness;
    const harnesses = [harness, withProjectModels];

    expect(resolveHarnessesForCwd(harnesses, "/workspace/project-a").map((p) => p.models)).toEqual([
      [],
      [projectModel],
    ]);
    expect(resolveHarnessesForCwd(harnesses, "/workspace/project-a")[0]).toBe(harness);
    expect(resolveHarnessesForCwd(harnesses, "/workspace/project-b")).toBe(harnesses);
  });
});

describe("provider workspace snapshot refresh atom", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const cwd = "/workspace/project-a";
  const environmentId = EnvironmentId.make("env");
  const withSnapshot = (
    checkedAt: string,
    slashCommandsPending?: boolean,
    fallbackCwd?: string,
  ): ReadonlyArray<ServerHarness> => [
    {
      ...harness,
      workspaceSnapshots: [
        {
          ...harness.workspaceSnapshots[0]!,
          ...(fallbackCwd === undefined ? {} : { fallbackCwd }),
          checkedAt,
          ...(slashCommandsPending ? { slashCommandsPending } : {}),
        },
      ],
    },
  ];
  const noSnapshot: ReadonlyArray<ServerHarness> = [{ ...harness, workspaceSnapshots: [] }];

  type Response = () =>
    | ReadonlyArray<ServerHarness>
    | null
    | Promise<ReadonlyArray<ServerHarness> | null>;

  function setup(
    initialHarnesses: ReadonlyArray<ServerHarness>,
    initialResponses?: Response[],
    // The client drops a reply whose provider changed while it was in flight.
    options?: { readonly droppedReplies?: number },
  ) {
    let droppedReplies = options?.droppedReplies ?? 0;
    const harnessesAtom = Atom.make<ReadonlyArray<ServerHarness> | null>(initialHarnesses);
    const responses: Response[] = [...(initialResponses ?? [])];
    const run = vi.fn(() =>
      Effect.promise(async () => (responses.shift() ?? (() => null))()).pipe(
        Effect.flatMap((harnesses) => {
          if (harnesses === null) return Effect.fail("offline");
          if (droppedReplies > 0) droppedReplies -= 1;
          else registry.set(harnessesAtom, harnesses);
          return Effect.succeed({ harnesses });
        }),
      ),
    );
    const family = createHarnessWorkspaceSnapshotRefreshAtomFamily({
      harnesses: () => harnessesAtom,
      refreshHarnesses: { label: "refresh", run },
    });
    const registry = AtomRegistry.make();
    const atom = family({ environmentId, instanceId: harness.instanceId, cwd });
    const unmount = registry.mount(atom);
    return { registry, atom, family, harnessesAtom, responses, run, unmount };
  }

  it("scans a missing snapshot once and skips a repeat inside the TTL", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, atom, family, responses, run, unmount } = setup(noSnapshot);
    // A second composer on the same target shares the scan.
    registry.mount(family({ environmentId, instanceId: harness.instanceId, cwd }))();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(expect.anything(), {
      environmentId,
      input: { instanceId: harness.instanceId, cwd },
    });
    responses.push(() => withSnapshot("2026-01-01T00:00:00.000Z"));
    await vi.advanceTimersByTimeAsync(0);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("does not rescan a current snapshot, and rescans once it ages past the TTL", () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:01:00.000Z") });
    const { registry, atom, run, unmount } = setup(withSnapshot("2026-01-01T00:00:00.000Z"));
    expect(run).not.toHaveBeenCalled();
    vi.setSystemTime(Date.parse("2026-01-01T00:05:00.000Z"));
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("asks again for a fallback snapshot on a later check, inside the TTL", async () => {
    const start = "2026-01-01T00:00:00.000Z";
    vi.useFakeTimers({ now: Date.parse(start) });
    const fallback = withSnapshot(start, false, "/workspace");
    const { registry, atom, run, unmount } = setup(fallback, [
      () => fallback,
      () => withSnapshot("2026-01-01T00:00:10.000Z"),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(1);

    // Time alone asks nothing: only a check does.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(1);
    registry.refresh(atom);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);

    // The folder's own snapshot is held for the TTL again.
    await vi.advanceTimersByTimeAsync(10_000);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("cools down a failed scan, then retries on its own while the scan stays pending", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, atom, run, unmount } = setup(withSnapshot("2026-01-01T00:00:00.000Z", true));
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    unmount();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops retrying after three failed scans until the TTL lapses", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, atom, run, unmount } = setup(withSnapshot("2026-01-01T00:00:00.000Z", true));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(3);
    registry.refresh(atom);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(Date.parse("2026-01-01T00:10:00.000Z"));
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(4);
    unmount();
  });

  it("reports skills loading while a missing snapshot is scanned, until it arrives", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const scanned = withSnapshot("2026-01-01T00:00:00.000Z");
    const { registry, atom, harnessesAtom, unmount } = setup(noSnapshot, [() => scanned]);
    expect(isHarnessWorkspaceSnapshotScanning(registry.get(atom))).toBe(true);
    registry.set(harnessesAtom, scanned);
    await vi.advanceTimersByTimeAsync(0);
    expect(isHarnessWorkspaceSnapshotScanning(registry.get(atom))).toBe(false);
    unmount();
  });
});
