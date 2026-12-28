import {
  type EnvironmentId,
  type ProjectReadFileResult,
  isHarnessWorkspaceSnapshotCurrent,
  isHarnessWorkspaceSnapshotPending,
  HARNESS_WORKSPACE_SNAPSHOT_TTL_MS,
  type HarnessInstanceId,
  type ServerHarness,
  type ServerHarnessSkill,
  type ServerHarnessSlashCommand,
} from "@xcode/contracts";
import { Atom } from "effect/reactivity";

import { deadlineStore } from "./clock.ts";
import { maskMarkdownFrontmatter } from "@xcode/shared/markdownFrontmatter";
import { getHarnessClient } from "./harnessClients.ts";
import type { RetainedSkillMentions } from "./state/environmentServers.ts";
import { type AtomCommand, runAtomCommand } from "./state/runtime.ts";

export function harnessSkillInstructions(
  file: Pick<ProjectReadFileResult, "contents" | "exists" | "truncated">,
): string | null {
  if (file.exists === false || file.truncated) return null;
  return maskMarkdownFrontmatter(file.contents).trim() || null;
}

/** A provider names a skill it keeps in memory with a URI (`acp://`, OpenCode's `skill://`). */
export function harnessSkillHasFile(skill: Pick<ServerHarnessSkill, "path">): boolean {
  return !/^[a-z][a-z\d+.-]*:\/\//i.test(skill.path);
}

export type HarnessSkillSourceKind = "app" | "repo" | "project" | "personal" | "system" | "other";

function normalizePathSeparators(pathValue: string): string {
  return pathValue.replaceAll("\\", "/");
}

/** Lowercase before NFC: lowercasing can leave decomposed text, so composing comes last. */
export function harnessSkillSearchText(value: string | undefined): string {
  return value?.toLowerCase().normalize("NFC") ?? "";
}

function skillNameKey({ name }: { readonly name: string }) {
  return harnessSkillSearchText(name.trim());
}

export function dedupeHarnessSkillsByName(
  skills: ReadonlyArray<ServerHarnessSkill>,
): ServerHarnessSkill[] {
  const seenNames = new Set<string>();
  return skills.filter((skill) => {
    const normalizedName = skillNameKey(skill);
    if (seenNames.has(normalizedName)) {
      return false;
    }
    seenNames.add(normalizedName);
    return true;
  });
}

/**
 * Exclude disabled and agent-only skills (Claude Code's `user-invocable: false`).
 * Skills the agent cannot start on its own can still be invoked by users in the provider's native form.
 */
export function isHarnessSkillUserInvocable(
  skill: Pick<ServerHarnessSkill, "enabled" | "userInvocable">,
): boolean {
  return skill.enabled && skill.userInvocable !== false;
}

export function getHarnessSkillsForSlashMenu(
  skills: ReadonlyArray<ServerHarnessSkill>,
  showSkillsInSlashMenu: boolean,
): ServerHarnessSkill[] {
  return showSkillsInSlashMenu
    ? dedupeHarnessSkillsByName(skills.filter(isHarnessSkillUserInvocable))
    : [];
}

/**
 * Claude Code lists each user-invocable skill as a native command too; those stay hidden even when skills are.
 * Providers whose same-named commands run natively keep them, and `dedupeSlashMenuItems` drops the skill instead.
 * Pi can list an extension command and a prompt template under one name. It runs the first, and menus need unique rows.
 */
export function getHarnessSlashCommandsForSlashMenu(
  slashCommands: ReadonlyArray<ServerHarnessSlashCommand>,
  skills: ReadonlyArray<ServerHarnessSkill>,
  driver: ServerHarness["driver"],
  showSkillsInSlashMenu = true,
): ReadonlyArray<ServerHarnessSlashCommand> {
  const seenNames = new Set<string>();
  const commands = slashCommands.filter(({ name }) => {
    if (seenNames.has(name)) return false;
    seenNames.add(name);
    return true;
  });
  if (showSkillsInSlashMenu && getHarnessClient(driver)?.nativeCommandsShadowSkills) {
    return commands;
  }

  const skillNames = new Set(skills.filter(isHarnessSkillUserInvocable).map(skillNameKey));
  return commands.filter((command) => !skillNames.has(skillNameKey(command)));
}

export function dedupeSlashMenuItems<
  T extends {
    readonly type: string;
    readonly command?: string | ServerHarnessSlashCommand;
    readonly skill?: ServerHarnessSkill;
  },
>(items: T[]): T[] {
  const commands = new Set<string>();
  for (const item of items) {
    if (item.type === "harness-slash-command" && typeof item.command === "object") {
      commands.add(skillNameKey(item.command));
    }
  }
  return items.filter((item) => !item.skill || !commands.has(skillNameKey(item.skill)));
}

export function resolveHarnessSkillSourceKind(
  skill: Pick<ServerHarnessSkill, "path" | "scope">,
): HarnessSkillSourceKind {
  const normalizedPath = normalizePathSeparators(skill.path);
  if (normalizedPath.includes("/.codex/plugins/") || normalizedPath.includes("/.agents/plugins/")) {
    return "app";
  }

  const normalizedScope = skill.scope?.trim().toLowerCase();
  switch (normalizedScope) {
    case "repo":
    case "repository":
      return "repo";
    case "project":
    case "workspace":
    case "local":
      return "project";
    case "user":
    case "personal":
      return "personal";
    case "system":
      return "system";
    case undefined:
    case "":
      return "other";
    default:
      return "other";
  }
}

function resolveHarnessWorkspaceSnapshot(harness: ServerHarness, cwd: string | null | undefined) {
  if (!cwd) return undefined;
  return harness.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
}

function hasCompleteHarnessWorkspaceSnapshot(
  harness: ServerHarness | null | undefined,
  cwd: string | null | undefined,
): boolean {
  const snapshot = harness && resolveHarnessWorkspaceSnapshot(harness, cwd);
  return Boolean(snapshot && !isHarnessWorkspaceSnapshotPending(snapshot));
}

function hasCurrentHarnessWorkspaceSnapshot(
  harness: ServerHarness | null | undefined,
  cwd: string | null | undefined,
  nowMs: number,
): boolean {
  const snapshot = harness && resolveHarnessWorkspaceSnapshot(harness, cwd);
  return Boolean(
    snapshot &&
    !isHarnessWorkspaceSnapshotPending(snapshot) &&
    isHarnessWorkspaceSnapshotCurrent(snapshot, nowMs),
  );
}

// The agent reloads skills on these, but the composer's per-cwd skill list is cached separately.
const SKILL_RELOAD_COMMANDS = new Set(["/reload-skills", "/reload-plugins"]);

export function isSkillReloadCommand(prompt: string): boolean {
  return SKILL_RELOAD_COMMANDS.has(prompt.trim().toLowerCase());
}

export function resolveHarnessSkillsForCwd(
  harness: ServerHarness,
  cwd: string | null | undefined,
): ServerHarness["skills"] {
  return resolveHarnessWorkspaceSnapshot(harness, cwd)?.skills ?? harness.skills;
}

/** A skill a sent message can name. Only the name is known until the thread's folder is scanned. */
export type HarnessMentionSkill = Pick<ServerHarnessSkill, "name"> &
  Partial<Pick<ServerHarnessSkill, "displayName" | "description" | "shortDescription" | "path">>;

/**
 * The skills sent messages show as chips. A provider that lists skills per folder has none before
 * the folder's scan answers, so the names kept from its last scan stand in until then. Never offer
 * these as commands: the folder's own skills and overrides are not known yet.
 */
export function resolveHarnessMentionSkillsForCwd(
  harness: ServerHarness,
  cwd: string | null | undefined,
  retained: ReadonlyArray<RetainedSkillMentions>,
): ReadonlyArray<HarnessMentionSkill> {
  const snapshot = resolveHarnessWorkspaceSnapshot(harness, cwd);
  if (snapshot !== undefined) return snapshot.skills;
  if (harness.skills.length > 0) return harness.skills;
  return (
    retained.find((entry) => entry.instanceId === harness.instanceId)?.skills ?? harness.skills
  );
}

export function resolveHarnessSlashCommandsForCwd(
  harness: ServerHarness,
  cwd: string | null | undefined,
): ServerHarness["slashCommands"] {
  return resolveHarnessWorkspaceSnapshot(harness, cwd)?.slashCommands ?? harness.slashCommands;
}

/** A project's own provider config can add models that only its workspace snapshot lists. */
function resolveHarnessModelsForCwd(
  harness: ServerHarness,
  cwd: string | null | undefined,
): ServerHarness["models"] {
  return resolveHarnessWorkspaceSnapshot(harness, cwd)?.models ?? harness.models;
}

/** Providers keep their identity unless the cwd has its own catalog. */
export function resolveHarnessesForCwd<P extends ServerHarness>(
  harnesses: ReadonlyArray<P>,
  cwd: string | null | undefined,
): ReadonlyArray<P> {
  const resolved = harnesses.map((harness) => {
    const models = resolveHarnessModelsForCwd(harness, cwd);
    return models === harness.models ? harness : { ...harness, models };
  });
  return resolved.every((harness, index) => harness === harnesses[index]) ? harnesses : resolved;
}

const WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS = 10_000;
// A cwd that never scans, such as a deleted worktree, would otherwise retry forever.
const WORKSPACE_SNAPSHOT_MAX_ATTEMPTS = 3;

export interface HarnessWorkspaceSnapshotRefreshState {
  /**
   * When the last scan was requested. A request inside the TTL (the retry
   * cooldown for a fallback snapshot) is not repeated, so a client clock
   * ahead of the server's cannot loop rescans.
   */
  readonly requestedAt: number | null;
  /** A failed scan is not retried before this time. */
  readonly retryNotBefore: number | null;
  /** Failed scans within the current request TTL. */
  readonly failedAttempts: number;
  readonly hadSnapshot: boolean;
  /** The server published a partial snapshot and is still discovering. */
  readonly snapshotPending: boolean;
}

const initialHarnessWorkspaceSnapshotRefreshState: HarnessWorkspaceSnapshotRefreshState = {
  requestedAt: null,
  retryNotBefore: null,
  failedAttempts: 0,
  hadSnapshot: false,
  snapshotPending: false,
};

/**
 * Decides whether a composer looking at `cwd` should ask the server to rescan
 * the provider's workspace, and when to look again if a retry is due while the
 * server still reports the scan as pending.
 */
function planHarnessWorkspaceSnapshotRefresh(
  previous: HarnessWorkspaceSnapshotRefreshState,
  harness: ServerHarness | null | undefined,
  cwd: string,
  now: number,
): {
  readonly state: HarnessWorkspaceSnapshotRefreshState;
  readonly refresh: boolean;
  readonly recheckAt: number | null;
} {
  const hasSnapshot = hasCompleteHarnessWorkspaceSnapshot(harness, cwd);
  const snapshot = harness && resolveHarnessWorkspaceSnapshot(harness, cwd);
  const pending = Boolean(snapshot && isHarnessWorkspaceSnapshotPending(snapshot));
  // Losing a snapshot (the server dropped it) lifts both the TTL and the retry
  // cooldown so the scan happens at once.
  const lost = previous.hadSnapshot && !hasSnapshot;
  const requestedAt = lost ? null : previous.requestedAt;
  const retryNotBefore =
    lost || (previous.retryNotBefore !== null && now >= previous.retryNotBefore)
      ? null
      : previous.retryNotBefore;
  const state = {
    requestedAt,
    retryNotBefore,
    failedAttempts:
      lost || (requestedAt !== null && now - requestedAt >= HARNESS_WORKSPACE_SNAPSHOT_TTL_MS)
        ? 0
        : previous.failedAttempts,
    hadSnapshot: hasSnapshot,
    snapshotPending: pending,
  };
  // A fallback snapshot lists another directory's skills because this cwd's folder was missing.
  // Nothing announces the folder's return, so the next checks ask again; the server answers
  // from its cached scan while the folder is still gone.
  const fallback =
    snapshot?.fallbackCwd !== undefined && state.failedAttempts < WORKSPACE_SNAPSHOT_MAX_ATTEMPTS;
  const refresh =
    (requestedAt === null ||
      now - requestedAt >=
        (fallback ? WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS : HARNESS_WORKSPACE_SNAPSHOT_TTL_MS)) &&
    (fallback || !hasCurrentHarnessWorkspaceSnapshot(harness, cwd, now)) &&
    retryNotBefore === null;
  if (refresh) {
    return { state: { ...state, requestedAt: now }, refresh: true, recheckAt: null };
  }
  return { state, refresh: false, recheckAt: pending ? retryNotBefore : null };
}

/**
 * A scan that failed, or finished without a complete snapshot, cools down
 * before retrying. After the last attempt the request marker stays, so only
 * the TTL (or a snapshot loss) lets the next scan through.
 */
function failHarnessWorkspaceSnapshotRefresh(
  state: HarnessWorkspaceSnapshotRefreshState,
  requestedAt: number,
  now: number,
  cooldownMs = WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS,
): HarnessWorkspaceSnapshotRefreshState {
  // A newer request, or a snapshot loss, already superseded this one.
  if (state.requestedAt !== requestedAt) return state;
  const failedAttempts = state.failedAttempts + 1;
  if (failedAttempts >= WORKSPACE_SNAPSHOT_MAX_ATTEMPTS) return { ...state, failedAttempts };
  return {
    ...state,
    requestedAt: null,
    retryNotBefore: cooldownMs === 0 ? null : now + cooldownMs,
    failedAttempts,
  };
}

/**
 * A scan is in flight, or the server is still discovering, for a cwd without a
 * complete snapshot, so its skills and commands may still arrive. A failed scan
 * clears `requestedAt`, and exhausted attempts end it, so this cannot stay true
 * for a scan that will not finish.
 */
export function isHarnessWorkspaceSnapshotScanning(
  state: HarnessWorkspaceSnapshotRefreshState | undefined,
): boolean {
  return (
    state !== undefined &&
    (state.requestedAt !== null || state.snapshotPending) &&
    !state.hadSnapshot &&
    state.failedAttempts < WORKSPACE_SNAPSHOT_MAX_ATTEMPTS
  );
}

type WorkspaceSnapshotStatus = "absent" | "pending" | "complete";

function resolveWorkspaceSnapshotStatus(
  harness: ServerHarness | undefined,
  cwd: string,
): WorkspaceSnapshotStatus {
  const snapshot = harness && resolveHarnessWorkspaceSnapshot(harness, cwd);
  if (!snapshot) return "absent";
  return isHarnessWorkspaceSnapshotPending(snapshot) ? "pending" : "complete";
}

interface HarnessWorkspaceSnapshotRefreshTarget {
  readonly environmentId: EnvironmentId;
  readonly instanceId: HarnessInstanceId;
  readonly cwd: string;
}

/**
 * Keeps one environment/provider/cwd workspace snapshot fresh while mounted:
 * reading scans when it is missing or stale, and refreshing re-checks (the
 * composer does as the user types). It owns the retry timer, so the timer dies
 * with the last subscriber.
 */
export function createHarnessWorkspaceSnapshotRefreshAtomFamily(input: {
  readonly harnesses: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<ServerHarness> | null>;
  readonly refreshHarnesses: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly instanceId: HarnessInstanceId; readonly cwd: string };
    },
    { readonly harnesses: ReadonlyArray<ServerHarness> },
    unknown
  >;
}) {
  // Plain-object keys compare structurally (Effect `Equal`/`Hash`).
  const family = Atom.family((target: HarnessWorkspaceSnapshotRefreshTarget) => {
    const { environmentId, instanceId, cwd } = target;
    const key = `${environmentId}:${instanceId}:${cwd}`;
    const findHarness = (harnesses: ReadonlyArray<ServerHarness> | null) =>
      harnesses?.find((harness) => harness.instanceId === instanceId);
    const statusAtom = Atom.make((get) =>
      resolveWorkspaceSnapshotStatus(findHarness(get(input.harnesses(environmentId))), cwd),
    ).pipe(Atom.withLabel(`harness-workspace-snapshot-status:${key}`));
    type Update = (
      state: HarnessWorkspaceSnapshotRefreshState,
    ) => HarnessWorkspaceSnapshotRefreshState;
    const refreshAtom: Atom.Writable<HarnessWorkspaceSnapshotRefreshState, Update> = Atom.writable(
      (get): HarnessWorkspaceSnapshotRefreshState => {
        get(statusAtom);
        // `once`: unrelated harness updates must not trigger a check.
        const harness = findHarness(get.once(input.harnesses(environmentId)));
        // oxlint-disable-next-line effecttsgo/global-date -- atom read functions are synchronous, so the refresh plan reads the wall clock directly
        const now = Date.now();
        const previous = get.self<HarnessWorkspaceSnapshotRefreshState>();
        const plan = planHarnessWorkspaceSnapshotRefresh(
          previous._tag === "Some" ? previous.value : initialHarnessWorkspaceSnapshotRefreshState,
          harness,
          cwd,
          now,
        );
        if (plan.recheckAt !== null) {
          get.addFinalizer(deadlineStore(plan.recheckAt).subscribe(() => get.refreshSelf()));
        }
        if (!plan.refresh) return plan.state;
        const registry = get.registry;
        // Outlives this build on purpose: a rebuild must not drop the retry.
        // Once nothing subscribes, the retry state dies with the node; writing
        // would recreate and rebuild it, which scans again with no subscriber.
        const retry = (cooldownMs?: number) => {
          const node = registry.getNodes().get(refreshAtom);
          if (node === undefined || node.canBeRemoved) return;
          registry.set(refreshAtom, (state) =>
            // oxlint-disable-next-line effecttsgo/global-date -- the retry callback runs outside Effect and stamps when the failure happened
            failHarnessWorkspaceSnapshotRefresh(state, now, Date.now(), cooldownMs),
          );
        };
        const retryLater = () => retry();
        void runAtomCommand(
          registry,
          input.refreshHarnesses,
          { environmentId, input: { instanceId, cwd } },
          { reportFailure: false },
        ).then((result) => {
          const refreshedHarness =
            result._tag === "Success" ? findHarness(result.value.harnesses) : undefined;
          const snapshot =
            refreshedHarness && resolveHarnessWorkspaceSnapshot(refreshedHarness, cwd);
          // A new server timestamp proves progress even when the client clock is ahead.
          // oxlint-disable-next-line effecttsgo/global-date
          const completedAt = Date.now();
          const refreshed =
            hasCompleteHarnessWorkspaceSnapshot(refreshedHarness, cwd) &&
            (hasCurrentHarnessWorkspaceSnapshot(refreshedHarness, cwd, completedAt) ||
              snapshot?.checkedAt !==
                (harness && resolveHarnessWorkspaceSnapshot(harness, cwd))?.checkedAt);
          if (!refreshed) return retryLater();
          // A reply is dropped when the provider changed while it was in flight, such as a
          // SessionStart rescan; ask again at once for the snapshot that change produced.
          const held = findHarness(registry.get(input.harnesses(environmentId)));
          if (!hasCompleteHarnessWorkspaceSnapshot(held, cwd)) retry(0);
        }, retryLater);
        return plan.state;
      },
      (ctx, update: Update) => {
        ctx.setSelf(update(ctx.get(refreshAtom)));
        ctx.refreshSelf();
      },
    ).pipe(Atom.withLabel(`harness-workspace-snapshot-refresh:${key}`));
    return refreshAtom;
  });
  return (
    target: HarnessWorkspaceSnapshotRefreshTarget,
  ): Atom.Atom<HarnessWorkspaceSnapshotRefreshState> =>
    family({ environmentId: target.environmentId, instanceId: target.instanceId, cwd: target.cwd });
}
