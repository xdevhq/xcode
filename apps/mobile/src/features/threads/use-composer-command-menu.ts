import { threadPullRequestKeyOf } from "@xcode/client-runtime/thread-pull-requests";
import * as Dialog from "../../components/ui/Dialog";
import type {
  EnvironmentId,
  ProjectId,
  ServerHarness,
  ThreadId,
  ThreadPullRequestLink,
} from "@xcode/contracts";
import {
  type ComposerEnvironmentCandidate,
  matchComposerEnvironmentItems,
  matchComposerThreadItems,
} from "@xcode/client-runtime/composerThreadItems";
import type { EnvironmentThreadShell } from "@xcode/client-runtime/state/models";

const EMPTY_THREAD_SHELLS: ReadonlyArray<EnvironmentThreadShell> = [];
const EMPTY_ENVIRONMENTS: ReadonlyArray<ComposerEnvironmentCandidate> = [];
const NO_LINKED_ENVIRONMENTS: ReadonlyMap<EnvironmentId, string> = new Map();
import { COMPOSER_CONTEXT_MAX_RECORDS } from "@xcode/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@xcode/shared/composerContextReferences";
import { environmentComposerContext, pullRequestComposerContext } from "../../lib/composerContext";
import { uuidv4 } from "../../lib/uuid";
import {
  getComposerDraftSnapshot,
  setComposerDraftContext,
  useComposerDraftSelection,
} from "../../state/use-composer-drafts";
import { USAGE_LIMITS_COMMAND } from "@xcode/shared/usageLimits";
import type { ModelPreferences } from "@xcode/contracts/settings";
import { enabledModelMentions } from "@xcode/shared/serverSettings";
import {
  detectComposerTrigger,
  replaceTextRange,
  serializeComposerFileLink,
  type ComposerTrigger,
} from "@xcode/shared/composerTrigger";
import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  scoreQueryMatch,
} from "@xcode/shared/searchRanking";
import {
  dedupeHarnessSkillsByName,
  getHarnessSkillsForSlashMenu,
  getHarnessSlashCommandsForSlashMenu,
  isHarnessSkillUserInvocable,
  resolveHarnessSkillsForCwd,
  resolveHarnessSlashCommandsForCwd,
} from "@xcode/client-runtime/harnessSkills";
import { RegistryContext } from "@effect/atom-react";
import { composerIssueItems } from "@xcode/client-runtime/composerIssueItems";
import {
  composerTriggerTokenEnd,
  createComposerInsertionGuard,
  managedCommandArgumentRange,
  managedSkillMenuItems,
  managedTextMenuItems,
  resolveManagedSkillInsertion,
} from "@xcode/client-runtime/composer-managed-resources";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@xcode/client-runtime/state/runtime";
import { executeAtomQuery } from "@xcode/client-runtime/state/runtime";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  formatComposerModelMention,
  rankComposerModelMentions,
} from "@xcode/client-runtime/composer-model-mentions";
import { msg, useGT, useMessages } from "gt-react-native";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import { harnessWorkspaceSnapshotRefresh } from "../../state/harness-workspace-snapshot-refresh";
import {
  useComposerPathSearch,
  useComposerPullRequestSearch,
  useDebouncedValue,
} from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import {
  issueSearchEnvironment,
  managedTextEnvironment,
  resourceCatalogInput,
  skillsEnvironment,
  useComposerResourceSubscriptions,
} from "../../state/resources";
import { resolveManagedTextResourceInsertion } from "../managedTextResources/managedTextResourceInsertion";
import { useAtomRefresh } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useThreadSearch } from "../../state/queries";
import type { ModelOption } from "../../lib/modelOptions";
import { m, type MessageResolver } from "../../i18n/messages";
import type { ComposerCommandItem } from "./ComposerCommandPopover";
import { scoreSlashSkillQuery } from "./composerSlashSkillSearch";

const idleWorkspaceSnapshotRefreshAtom: Atom.Atom<unknown> = Atom.make<void>(undefined).pipe(
  Atom.withLabel("mobile:harness-workspace-snapshot-refresh:idle"),
);

function composerSelectionAtEnd(draftMessage: string): ComposerEditorSelection {
  return { start: draftMessage.length, end: draftMessage.length };
}

/**
 * Whether the composer shows its menu. A failed catalog or issue lookup is
 * shown even with no rows, so the failure and its retry are never swallowed.
 */
export function isComposerMenuVisible(menu: {
  readonly trigger: { readonly kind: string } | null;
  readonly items: ReadonlyArray<unknown>;
  readonly error: string | null;
}): boolean {
  if (menu.trigger === null) return false;
  return menu.items.length > 0 || menu.trigger.kind === "pull-request" || menu.error !== null;
}

/**
 * A caret placed by an insertion (chips, pasted context) wins while the draft
 * still has the text it was placed in. Otherwise the composer's own caret is
 * clamped to the draft, and a caret from another owner starts at the end.
 */
export function resolveComposerMenuSelection(input: {
  readonly draftMessage: string;
  readonly ownerKey: string | null;
  readonly inserted: ComposerEditorSelection | null;
  readonly local: {
    readonly ownerKey: string | null;
    readonly start: number;
    readonly end: number;
  };
}): ComposerEditorSelection {
  if (input.inserted) return input.inserted;
  if (input.local.ownerKey !== input.ownerKey) return composerSelectionAtEnd(input.draftMessage);
  const length = input.draftMessage.length;
  return { start: Math.min(input.local.start, length), end: Math.min(input.local.end, length) };
}

const PULL_REQUEST_STATE_LABELS = {
  open: msg("open", { $context: "pull request state" }),
  closed: msg("closed", { $context: "pull request state" }),
  merged: msg("merged", { $context: "pull request state" }),
} as const;

export function buildComposerSlashCommandItems(
  input: {
    readonly query: string;
    readonly atMessageStart: boolean;
    readonly hasThread: boolean;
    readonly hasCompactableConversation?: boolean;
    readonly offersUsageLimits?: boolean;
    /** X Code's `/clear` replaces the provider's, which would clear a session X Code still treats as live. */
    readonly offersFreshSession?: boolean;
    readonly offersSideChat?: boolean;
    readonly selectedHarnessStatus: Pick<ServerHarness, "driver" | "slashCommands"> | null;
  },
  resolve: MessageResolver = m,
): ComposerCommandItem[] {
  const query = input.query.toLowerCase();
  const items: ComposerCommandItem[] = "model".includes(query)
    ? [
        {
          id: "cmd:model",
          type: "slash-command",
          command: "model",
          label: "/model",
          description: resolve(msg("Switch model")),
        },
      ]
    : [];

  // Providers expand commands only at the start of a message. X Code commands
  // change local state and do not have this restriction, except `/clear`.
  if (!input.atMessageStart) return items;
  if (input.offersSideChat) {
    for (const [command, description] of [
      ["side", resolve(msg("Ask a side question in a new side chat"))],
      ["btw", resolve(msg("Same as /side"))],
    ] as const) {
      if (!command.includes(query)) continue;
      items.push({
        id: `cmd:${command}`,
        type: "slash-command",
        command,
        label: `/${command}`,
        description,
      });
    }
  }
  if (input.offersFreshSession && "clear".includes(query)) {
    items.push({
      id: "cmd:clear",
      type: "slash-command",
      command: "clear",
      label: "/clear",
      description: resolve(msg("Start a fresh session")),
    });
  }
  for (const command of input.selectedHarnessStatus?.slashCommands ?? []) {
    if (!command.name.toLowerCase().includes(query)) continue;
    if (command.name === "clear" && input.offersFreshSession) continue;
    if (command.name === "compact" && !input.hasCompactableConversation) continue;
    if (command.name === USAGE_LIMITS_COMMAND.name && input.offersUsageLimits && !input.hasThread) {
      continue;
    }
    if (
      !input.hasThread &&
      input.selectedHarnessStatus?.driver === "codex" &&
      command.name === "feedback"
    ) {
      continue;
    }
    items.push({
      id: `pcmd:${command.name}`,
      type: "harness-slash-command",
      command,
      label: `/${command.name}`,
      description: command.description ?? "",
    });
  }
  return items;
}

export function buildComposerModelItems(
  modelOptions: ReadonlyArray<ModelOption>,
  query: string,
  harnesses: ReadonlyArray<ServerHarness>,
  preferences: ModelPreferences,
): ComposerCommandItem[] {
  // The picker retains saved selections even when their provider is no longer usable.
  const enabledByHarness = new Map(
    harnesses
      .filter(
        (harness) =>
          harness.installed &&
          harness.status === "ready" &&
          harness.auth.status !== "unauthenticated" &&
          harness.availability !== "unavailable",
      )
      .map(
        ({ instanceId }) =>
          [
            instanceId,
            enabledModelMentions(
              preferences.favorites
                .filter((favorite) => favorite.harness === instanceId)
                .map((favorite) => favorite.model),
              preferences.harnessModelPreferences[instanceId]?.mentions,
            ),
          ] as const,
      ),
  );
  return rankComposerModelMentions(
    modelOptions.filter(
      (option) =>
        enabledByHarness.get(option.selection.instanceId)?.has(option.selection.model) &&
        !option.isUnavailable &&
        !option.isHidden,
    ),
    query,
    (option) => ({
      name: option.label,
      slug: option.selection.model,
      ...(option.shortName ? { shortName: option.shortName } : {}),
      ...(option.subtitle ? { provider: option.subtitle } : {}),
      driverKind: option.harnessDriver,
      harnessDisplayName: option.harnessLabel,
    }),
  ).map((option) => ({
    id: `model:${option.key}`,
    type: "model",
    option,
    label: option.label,
    description: option.subtitle
      ? `${option.harnessLabel} · ${option.subtitle}`
      : option.harnessLabel,
  }));
}

export function resolveComposerCommandSelection(input: {
  readonly draftMessage: string;
  readonly trigger: Pick<ComposerTrigger, "rangeStart" | "rangeEnd">;
  readonly item: ComposerCommandItem;
}): { readonly text: string; readonly cursor: number } {
  const { draftMessage, trigger, item } = input;
  let replacement = "";
  if (item.type === "path") {
    replacement = `${serializeComposerFileLink(item.path)} `;
  } else if (item.type === "skill") {
    replacement = `$${item.skill.name} `;
  } else if (item.type === "slash-command") {
    replacement = `/${item.command} `;
  } else if (item.type === "harness-slash-command") {
    replacement = `/${item.command.name} `;
  } else if (item.type === "model") {
    replacement = `${formatComposerModelMention(item.option.selection.instanceId, item.option.selection.model)} `;
  }
  return replaceTextRange(draftMessage, trigger.rangeStart, trigger.rangeEnd, replacement);
}

export function useComposerCommandMenu({
  draftMessage,
  ownerKey,
  environmentId,
  threadShells = EMPTY_THREAD_SHELLS,
  environments = EMPTY_ENVIRONMENTS,
  linkedEnvironments = NO_LINKED_ENVIRONMENTS,
  currentThreadId = null,
  projectCwd,
  pullRequestProjectId = null,
  resourceProjectId = null,
  pullRequestRepository = null,
  threadPullRequests,
  selectedHarnessStatus,
  hasThread,
  hasCompactableConversation,
  offersUsageLimits = false,
  enabled = true,
  onChangeDraftMessage,
  onUsageLimits,
  onOpenModelPicker,
  modelOptions,
  modelHarnesses,
  modelPreferences,
  onFreshSession,
  offersSideChat = false,
}: {
  readonly draftMessage: string;
  readonly ownerKey: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly threadShells?: ReadonlyArray<EnvironmentThreadShell>;
  readonly environments?: ReadonlyArray<ComposerEnvironmentCandidate>;
  /** The machines `environmentId` links to, by name, whose threads the picker also offers. */
  readonly linkedEnvironments?: ReadonlyMap<EnvironmentId, string>;
  readonly currentThreadId?: ThreadId | null;
  readonly projectCwd: string | null;
  readonly pullRequestProjectId?: ProjectId | null;
  /** The draft's project, which scopes managed commands, snippets and skills. */
  readonly resourceProjectId?: ProjectId | null;
  readonly pullRequestRepository?: string | null;
  readonly threadPullRequests?: ReadonlyArray<ThreadPullRequestLink>;
  readonly selectedHarnessStatus: ServerHarness | null;
  readonly hasThread: boolean;
  readonly hasCompactableConversation: boolean;
  readonly offersUsageLimits?: boolean;
  readonly enabled?: boolean;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onUsageLimits?: () => void;
  /** `/model` opens this picker instead of inserting text. */
  readonly onOpenModelPicker: () => void;
  readonly modelOptions?: ReadonlyArray<ModelOption>;
  readonly modelHarnesses?: ReadonlyArray<ServerHarness>;
  readonly modelPreferences?: ModelPreferences;
  /** Arms a fresh session for the next message; absent where `/clear` is unavailable. */
  readonly onFreshSession?: () => void;
  readonly offersSideChat?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [localSelection, setLocalSelection] = useState(() => ({
    ownerKey,
    ...composerSelectionAtEnd(draftMessage),
  }));
  // Thread mentions rank by recency as of when the composer mounted.
  const [now] = useState(() => Date.now());
  const insertedSelection = useComposerDraftSelection(ownerKey, draftMessage);
  const selection = resolveComposerMenuSelection({
    draftMessage,
    ownerKey,
    inserted: insertedSelection,
    local: localSelection,
  });
  const setSelection = (next: ComposerEditorSelection) =>
    setLocalSelection({ ownerKey, start: next.start, end: next.end });

  const skills = selectedHarnessStatus
    ? resolveHarnessSkillsForCwd(selectedHarnessStatus, projectCwd)
    : [];
  const selectedHarnessInstanceId = selectedHarnessStatus?.instanceId;
  const refreshWorkspaceSnapshot = useAtomRefresh(
    environmentId && projectCwd && selectedHarnessInstanceId
      ? harnessWorkspaceSnapshotRefresh({
          environmentId,
          instanceId: selectedHarnessInstanceId,
          cwd: projectCwd,
        })
      : idleWorkspaceSnapshotRefreshAtom,
  );
  // Every draft change rechecks a stale snapshot, including drafts written by
  // another surface (a prompt link) that never move the editor selection.
  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- refreshes the provider workspace snapshot atom whenever the draft text changes from any surface
  useEffect(() => {
    refreshWorkspaceSnapshot();
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Draft changes are the recheck signal.
    draftMessage,
    refreshWorkspaceSnapshot,
  ]);
  const onSelectionChange = (nextSelection: ComposerEditorSelection) => {
    setSelection(nextSelection);
  };

  const trigger = (() => {
    if (!enabled || selection.start !== selection.end) {
      return null;
    }
    return detectComposerTrigger(draftMessage, selection.end);
  })();
  const pathSearch = useComposerPathSearch({
    environmentId,
    cwd: trigger?.kind === "path" ? projectCwd : null,
    query: trigger?.kind === "path" ? trigger.query : null,
  });
  // Mounts older settled threads matching the mention, here and on linked machines, which shells
  // may leave out.
  useThreadSearch(
    trigger?.kind === "path" && environmentId ? [environmentId, ...linkedEnvironments.keys()] : [],
    trigger?.kind === "path" ? trigger.query : "",
    { titlesOnly: true },
  );
  const pullRequestSearch = useComposerPullRequestSearch({
    environmentId,
    projectId: pullRequestProjectId,
    repository: pullRequestRepository,
    threadPullRequests,
    query: trigger?.kind === "pull-request" ? trigger.query : null,
  });

  const registry = useContext(RegistryContext);
  const resourceTarget =
    environmentId === null
      ? null
      : {
          environmentId,
          ...(resourceProjectId === null ? {} : { projectId: resourceProjectId }),
          ...(currentThreadId === null ? {} : { threadId: currentThreadId }),
        };
  const resourceInput = resourceTarget === null ? {} : resourceCatalogInput(resourceTarget);
  // A managed insertion resumes after a fetch; it compares against these, not its own render.
  const insertionHarnessId: string | null = selectedHarnessInstanceId ?? null;
  const latestRef = useRef({
    draftMessage,
    resourceTarget,
    ownerKey,
    selection,
    harnessInstanceId: insertionHarnessId,
  });
  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- mirrors the live draft and caret for managed insertions that resolve after an async fetch
  useLayoutEffect(() => {
    latestRef.current = {
      draftMessage,
      resourceTarget,
      ownerKey,
      selection,
      harnessInstanceId: insertionHarnessId,
    };
  });
  // Bumped when a pending managed insertion must not land: another selection,
  // a caret move, a closed menu, another provider, another draft owner, or unmount.
  const [insertionGuard] = useState(createComposerInsertionGuard);
  const readInsertion = () => {
    const latest = latestRef.current;
    if (latest.resourceTarget === null || latest.selection.start !== latest.selection.end)
      return null;
    return {
      ownerKey: latest.ownerKey ?? "",
      target: latest.resourceTarget,
      harnessInstanceId: latest.harnessInstanceId,
      draft: latest.draftMessage,
      cursor: latest.selection.end,
      selection: { start: latest.selection.start, end: latest.selection.end },
    };
  };
  const insertionContextRef = useRef("");
  const insertionContext = JSON.stringify([
    ownerKey,
    selection.start,
    selection.end,
    trigger !== null,
    insertionHarnessId,
  ]);
  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- cancels an in-flight managed insertion when the caret, menu, provider or draft owner changes
  useLayoutEffect(() => {
    if (insertionContextRef.current === insertionContext) return;
    insertionContextRef.current = insertionContext;
    insertionGuard.cancel();
  }, [insertionContext, insertionGuard]);
  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- cancels an in-flight managed insertion on unmount
  useEffect(
    () => () => {
      insertionGuard.cancel();
    },
    [insertionGuard],
  );
  // Open menus follow catalog edits made elsewhere instead of offering a stale list.
  useComposerResourceSubscriptions(
    resourceTarget !== null && (trigger?.kind === "slash-command" || trigger?.kind === "skill")
      ? {
          target: resourceTarget,
          kind: trigger.kind === "skill" ? "skills" : "text",
          ...(trigger.kind === "skill" && selectedHarnessStatus
            ? { harnessInstanceId: selectedHarnessStatus.instanceId }
            : {}),
        }
      : null,
  );
  const managedTextCatalog = useEnvironmentQuery(
    environmentId !== null && trigger?.kind === "slash-command"
      ? managedTextEnvironment.catalog({ environmentId, input: resourceInput })
      : null,
  );
  const managedSkillCatalog = useEnvironmentQuery(
    environmentId !== null && trigger?.kind === "skill"
      ? skillsEnvironment.catalog({
          environmentId,
          input: {
            ...resourceInput,
            ...(selectedHarnessStatus
              ? { harnessInstanceId: selectedHarnessStatus.instanceId }
              : {}),
          },
        })
      : null,
  );
  const issueQuery = trigger?.kind === "issue" ? trigger.query : null;
  const debouncedIssueQuery = useDebouncedValue(issueQuery, 180);
  const issueSearch = useEnvironmentQuery(
    environmentId !== null &&
      pullRequestProjectId !== null &&
      debouncedIssueQuery !== null &&
      debouncedIssueQuery === issueQuery
      ? issueSearchEnvironment.search({
          environmentId,
          input: { projectId: pullRequestProjectId, query: debouncedIssueQuery },
        })
      : null,
  );
  const managedSkillItems = managedSkillMenuItems({
    entries: managedSkillCatalog.data?.entries ?? [],
    query: trigger?.kind === "skill" ? trigger.query.replace(/^\p{Sc}+/u, "") : "",
    nativeSkillNames: skills.map((skill) => skill.name),
  }).map((item): ComposerCommandItem => ({
    id: item.id,
    type: "managed-skill",
    entry: item.entry,
    collidesWithNative: item.collidesWithNative,
    label: item.entry.name,
    description: gt("Adds its {scope} instructions to the message", { scope: item.entry.scope }),
  }));

  const items = ((): ComposerCommandItem[] => {
    if (!trigger) return [];

    if (trigger.kind === "issue") {
      return issueSearch.data === null || debouncedIssueQuery !== issueQuery
        ? []
        : composerIssueItems(issueSearch.data).map((item) => ({
            id: item.id,
            type: "issue",
            issue: item.issue,
            label: `#${item.issue.number}`,
            description: item.issue.title,
          }));
    }

    if (trigger.kind === "pull-request") {
      return pullRequestSearch.entries.map((entry) => ({
        id: `pr:${entry.projectId}:${threadPullRequestKeyOf(entry)}`,
        type: "pull-request",
        pullRequest: {
          number: entry.number,
          title: entry.title,
          url: entry.url,
          headBranch: entry.headBranch,
          baseBranch: entry.baseBranch,
          state: entry.state,
          isDraft: entry.isDraft,
        },
        label: `#${entry.number}`,
        description: `${entry.isDraft ? gt("Draft", { $context: "pull request state" }) : messages(PULL_REQUEST_STATE_LABELS[entry.state])} · ${
          entry.repository.toLowerCase() === pullRequestRepository?.toLowerCase()
            ? ""
            : `${entry.repository} · `
        }${entry.title}`,
      }));
    }

    if (trigger.kind === "slash-command") {
      const q = trigger.query.toLowerCase();
      const visibleSkills = getHarnessSkillsForSlashMenu(skills, true);
      const commandItems = buildComposerSlashCommandItems(
        {
          query: q,
          atMessageStart: trigger.rangeStart === 0,
          hasThread,
          hasCompactableConversation,
          offersUsageLimits,
          offersFreshSession: onFreshSession !== undefined,
          offersSideChat,
          selectedHarnessStatus: selectedHarnessStatus
            ? {
                ...selectedHarnessStatus,
                slashCommands: getHarnessSlashCommandsForSlashMenu(
                  resolveHarnessSlashCommandsForCwd(selectedHarnessStatus, projectCwd),
                  visibleSkills,
                ),
              }
            : null,
        },
        messages,
      );

      const skillItems = visibleSkills
        .flatMap((skill) => {
          const score = scoreSlashSkillQuery(skill, q);
          return score === null ? [] : [{ skill, score }];
        })
        .sort((left, right) => left.score - right.score)
        .map(({ skill }) => ({
          id: `skill:${skill.name}`,
          type: "skill" as const,
          skill,
          label: `skill:${skill.name}`,
          description: skill.shortDescription ?? skill.description ?? "",
        }));

      const managedItems = managedTextMenuItems({
        entries: managedTextCatalog.data?.entries ?? [],
        query: trigger.query,
        nativeCommandNames: (selectedHarnessStatus
          ? resolveHarnessSlashCommandsForCwd(selectedHarnessStatus, projectCwd)
          : []
        ).map((command) => command.name),
      }).map((item): ComposerCommandItem => ({
        id: item.id,
        type: "managed-text",
        entry: item.entry,
        collidesWithNative: item.collidesWithNative,
        label: `/${item.entry.key}`,
        description:
          item.entry.name ?? (item.entry.kind === "command" ? gt("Command") : gt("Snippet")),
      }));

      return [...commandItems, ...skillItems, ...managedItems];
    }

    if (trigger.kind === "skill") {
      const enabledSkills = dedupeHarnessSkillsByName(skills.filter(isHarnessSkillUserInvocable));
      const normalizedQuery = normalizeSearchQuery(trigger.query, {
        trimLeadingPattern: /^\p{Sc}+/u,
      });

      if (!normalizedQuery) {
        return [
          ...enabledSkills.slice(0, 20).map((skill) => ({
            id: `skill:${skill.name}`,
            type: "skill" as const,
            skill,
            label: skill.displayName ?? skill.name,
            description: skill.shortDescription ?? skill.description ?? "",
          })),
          ...managedSkillItems,
        ];
      }

      const ranked: Array<{
        item: (typeof enabledSkills)[number];
        score: number;
        tieBreaker: string;
      }> = [];
      for (const skill of enabledSkills) {
        const displayLabel = (skill.displayName ?? skill.name).toLowerCase();
        const scores = [
          scoreQueryMatch({
            value: skill.name.toLowerCase(),
            query: normalizedQuery,
            exactBase: 0,
            prefixBase: 2,
            boundaryBase: 4,
            includesBase: 6,
            fuzzyBase: 100,
            boundaryMarkers: ["-", "_", "/"],
          }),
          scoreQueryMatch({
            value: displayLabel,
            query: normalizedQuery,
            exactBase: 1,
            prefixBase: 3,
            boundaryBase: 5,
            includesBase: 7,
            fuzzyBase: 110,
          }),
          scoreQueryMatch({
            value: skill.shortDescription?.toLowerCase() ?? "",
            query: normalizedQuery,
            exactBase: 20,
            prefixBase: 22,
            boundaryBase: 24,
            includesBase: 26,
          }),
          scoreQueryMatch({
            value: skill.description?.toLowerCase() ?? "",
            query: normalizedQuery,
            exactBase: 30,
            prefixBase: 32,
            boundaryBase: 34,
            includesBase: 36,
          }),
        ].filter((score): score is number => score !== null);

        if (scores.length > 0) {
          insertRankedSearchResult(
            ranked,
            {
              item: skill,
              score: Math.min(...scores),
              tieBreaker: `${displayLabel}\u0000${skill.name}`,
            },
            20,
          );
        }
      }

      return [
        ...ranked.map(({ item: skill }) => ({
          id: `skill:${skill.name}`,
          type: "skill" as const,
          skill,
          label: skill.displayName ?? skill.name,
          description: skill.shortDescription ?? skill.description ?? "",
        })),
        ...managedSkillItems,
      ];
    }

    if (trigger.kind === "path") {
      const threadItems = environmentId
        ? matchComposerThreadItems(
            {
              shells: threadShells,
              environmentId,
              linkedEnvironments,
              excludeThreadId: currentThreadId,
              query: trigger.query,
              now,
            },
            messages,
          )
        : [];
      const environmentItems = environmentId
        ? matchComposerEnvironmentItems(
            { environments, linkedEnvironments, environmentId, query: trigger.query },
            messages,
          )
        : [];
      const modelItems =
        modelOptions && modelHarnesses && modelPreferences
          ? buildComposerModelItems(modelOptions, trigger.query, modelHarnesses, modelPreferences)
          : [];
      return [
        ...threadItems,
        ...environmentItems,
        ...modelItems,
        ...pathSearch.entries.map((entry) => {
          const parts = entry.path.normalize("NFC").split("/");
          return {
            id: `path:${entry.path}`,
            type: "path" as const,
            path: entry.path,
            kind: entry.kind,
            label: parts[parts.length - 1] ?? entry.path,
            description: parts.length > 1 ? parts.slice(0, -1).join("/") : "",
          };
        }),
      ];
    }

    return [];
  })();

  const onSelectRef = useRef<(item: ComposerCommandItem) => void>(() => undefined);
  const reportInsertionFailure = (
    label: string,
    item: ComposerCommandItem,
    result: Parameters<typeof isAtomCommandInterrupted>[0] & { readonly _tag: "Failure" },
  ) => {
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    Dialog.confirm({
      title: gt("Couldn't insert {label}", { label }),
      message: gt("{reason} Your draft is unchanged.", {
        reason:
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : gt("It couldn't be read from this environment."),
      }),
      confirmText: gt("Try again"),
      onConfirm: () => onSelectRef.current(item),
    });
  };

  /**
   * Expands a managed command or snippet at selection time. After the content
   * fetch the catalog is reread and everything is compared again, so nothing
   * lands in another draft or after the user moved on.
   */
  const insertManagedText = async (
    item: Extract<ComposerCommandItem, { type: "managed-text" }>,
    selectedTrigger: ComposerTrigger,
  ) => {
    const pending = insertionGuard.begin(readInsertion);
    if (pending === null) return;
    const { selected } = pending;
    const expectedDraft = selected.draft;
    const range =
      item.entry.kind === "command"
        ? managedCommandArgumentRange(expectedDraft, selected.cursor)
        : { argument: "", rangeEnd: composerTriggerTokenEnd(expectedDraft, selected.cursor) };
    const scope = resourceCatalogInput(selected.target);
    const content = await executeAtomQuery(
      registry,
      managedTextEnvironment.content({
        environmentId: selected.target.environmentId,
        input: {
          kind: item.entry.kind,
          id: item.entry.id,
          expectedRevision: item.entry.revision,
          ...scope,
        },
      }),
      { reportFailure: false },
    );
    const catalog =
      content._tag === "Success"
        ? await executeAtomQuery(
            registry,
            managedTextEnvironment.catalog({
              environmentId: selected.target.environmentId,
              input: scope,
            }),
            { refresh: true, reportFailure: false },
          )
        : content;
    if (!pending.isCurrent()) return;
    if (content._tag !== "Success")
      return reportInsertionFailure(`/${item.entry.key}`, item, content);
    if (catalog._tag !== "Success")
      return reportInsertionFailure(`/${item.entry.key}`, item, catalog);
    const result = resolveManagedTextResourceInsertion({
      selectedTarget: selected.target,
      currentTarget: selected.target,
      selected: item.entry,
      content: content.value,
      currentEntries: catalog.value.entries,
      draft: selected.draft,
      expectedDraft,
      rangeStart: selectedTrigger.rangeStart,
      rangeEnd: range.rangeEnd,
      argument: range.argument,
    });
    if (result.status === "inserted") {
      onChangeDraftMessage(result.text);
      setSelection({ start: result.cursor, end: result.cursor });
    } else if (result.status === "stale-resource") {
      Dialog.alert(
        gt("/{key} changed", { key: item.entry.key }),
        gt("Choose it again to use the current version."),
      );
    }
  };

  /**
   * Inserts the verified body of a managed skill as ordinary draft text. A
   * provider skill with the same key keeps its own `$key` row.
   */
  const insertManagedSkill = async (
    item: Extract<ComposerCommandItem, { type: "managed-skill" }>,
    selectedTrigger: ComposerTrigger,
  ) => {
    const pending = insertionGuard.begin(readInsertion);
    if (pending === null) return;
    const { selected } = pending;
    const scope = resourceCatalogInput(selected.target);
    const harnessInstanceId = selectedHarnessStatus?.instanceId;
    const content = await executeAtomQuery(
      registry,
      skillsEnvironment.content({
        environmentId: selected.target.environmentId,
        input: { skillId: item.entry.id, ...scope },
      }),
      { refresh: true, reportFailure: false },
    );
    const catalog =
      content._tag === "Success"
        ? await executeAtomQuery(
            registry,
            skillsEnvironment.catalog({
              environmentId: selected.target.environmentId,
              input: {
                ...scope,
                ...(harnessInstanceId === undefined ? {} : { harnessInstanceId }),
              },
            }),
            { refresh: true, reportFailure: false },
          )
        : content;
    if (!pending.isCurrent()) return;
    if (content._tag !== "Success") return reportInsertionFailure(item.entry.name, item, content);
    if (catalog._tag !== "Success") return reportInsertionFailure(item.entry.name, item, catalog);
    const result = resolveManagedSkillInsertion({
      selected: item.entry,
      content: content.value,
      currentEntries: catalog.value.entries,
      draft: selected.draft,
      rangeStart: selectedTrigger.rangeStart,
      rangeEnd: composerTriggerTokenEnd(selected.draft, selected.cursor),
    });
    if (result.status === "inserted") {
      onChangeDraftMessage(result.text);
      setSelection({ start: result.cursor, end: result.cursor });
    } else if (result.status === "stale-resource") {
      Dialog.alert(
        gt("{name} changed", { name: item.entry.name }),
        gt(
          "It was edited, turned off or replaced while loading. Choose it again to use the current version.",
        ),
      );
    }
  };

  const onSelect = (item: ComposerCommandItem) => {
    if (!trigger) return;
    if (item.type === "issue") {
      if (trigger.kind !== "issue" || !items.some((candidate) => candidate.id === item.id)) return;
      const result = replaceTextRange(
        draftMessage,
        trigger.rangeStart,
        trigger.rangeEnd,
        `${item.issue.url} `,
      );
      onChangeDraftMessage(result.text);
      setSelection({ start: result.cursor, end: result.cursor });
      return;
    }
    if (item.type === "managed-skill") {
      if (trigger.kind === "skill") void insertManagedSkill(item, trigger);
      return;
    }
    if (item.type === "managed-text") {
      if (trigger.kind === "slash-command") void insertManagedText(item, trigger);
      return;
    }
    if (item.type === "environment") {
      if (!ownerKey || trigger.kind !== "path") return;
      const record = environmentComposerContext(item.environmentId, item.label);
      const existing = getComposerDraftSnapshot(ownerKey).context?.records ?? [];
      const alreadyAttached = existing.some((entry) => entry.contextId === record.contextId);
      if (!alreadyAttached && existing.length >= COMPOSER_CONTEXT_MAX_RECORDS) {
        Dialog.alert(
          gt("Too many context items"),
          gt("Remove some context from the draft and try again."),
        );
        return;
      }
      const result = replaceTextRange(
        draftMessage,
        trigger.rangeStart,
        trigger.rangeEnd,
        `${formatComposerContextReference(record)} `,
      );
      onChangeDraftMessage(result.text);
      if (!alreadyAttached) {
        const draft = getComposerDraftSnapshot(ownerKey);
        setComposerDraftContext(ownerKey, {
          version: 1,
          records: [...(draft.context?.records ?? []), record],
        });
      }
      setSelection({ start: result.cursor, end: result.cursor });
      return;
    }
    if (item.type === "thread") {
      if (!ownerKey || trigger.kind !== "path") return;
      const shell = threadShells.find(
        (candidate) =>
          candidate.environmentId === item.thread.environmentId &&
          candidate.id === item.thread.threadId,
      );
      if (!shell) return;
      const record = threadContextRecord(item.thread, shell.title);
      const existing = getComposerDraftSnapshot(ownerKey).context?.records ?? [];
      const alreadyAttached = existing.some((entry) => entry.contextId === record.contextId);
      if (!alreadyAttached && existing.length >= COMPOSER_CONTEXT_MAX_RECORDS) {
        Dialog.alert(
          gt("Too many context items"),
          gt("Remove some context from the draft and try again."),
        );
        return;
      }
      const result = replaceTextRange(
        draftMessage,
        trigger.rangeStart,
        trigger.rangeEnd,
        `${formatComposerContextReference(record)} `,
      );
      onChangeDraftMessage(result.text);
      if (!alreadyAttached) {
        const draft = getComposerDraftSnapshot(ownerKey);
        setComposerDraftContext(ownerKey, {
          version: 1,
          records: [...(draft.context?.records ?? []), record],
        });
      }
      setSelection({ start: result.cursor, end: result.cursor });
      return;
    }
    if (item.type === "pull-request") {
      if (
        !ownerKey ||
        trigger.kind !== "pull-request" ||
        !items.some((candidate) => candidate.id === item.id)
      )
        return;
      const record = pullRequestComposerContext(item.pullRequest, uuidv4());
      if (
        (getComposerDraftSnapshot(ownerKey).context?.records.length ?? 0) >=
        COMPOSER_CONTEXT_MAX_RECORDS
      ) {
        Dialog.alert(
          gt("Too many context items"),
          gt("Remove some context from the draft and try again."),
        );
        return;
      }
      const result = replaceTextRange(
        draftMessage,
        trigger.rangeStart,
        trigger.rangeEnd,
        `${formatComposerContextReference(record)} `,
      );
      onChangeDraftMessage(result.text);
      const draft = getComposerDraftSnapshot(ownerKey);
      setComposerDraftContext(ownerKey, {
        version: 1,
        records: [...(draft.context?.records ?? []), record],
      });
      setSelection({ start: result.cursor, end: result.cursor });
      return;
    }

    const clearTriggerThen = (action: () => void) => {
      const cleared = replaceTextRange(draftMessage, trigger.rangeStart, trigger.rangeEnd, "");
      setSelection({ start: cleared.cursor, end: cleared.cursor });
      onChangeDraftMessage(cleared.text);
      action();
    };
    if (item.type === "slash-command" && item.command === "model") {
      clearTriggerThen(onOpenModelPicker);
      return;
    }
    if (item.type === "slash-command" && item.command === "clear" && onFreshSession) {
      clearTriggerThen(onFreshSession);
      return;
    }
    if (
      item.type === "harness-slash-command" &&
      item.command.name === USAGE_LIMITS_COMMAND.name &&
      onUsageLimits
    ) {
      clearTriggerThen(onUsageLimits);
      return;
    }

    const result = resolveComposerCommandSelection({ draftMessage, trigger, item });
    setSelection({ start: result.cursor, end: result.cursor });
    onChangeDraftMessage(result.text);
  };

  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- points the confirm dialog's deferred callback at the latest selection handler
  useLayoutEffect(() => {
    onSelectRef.current = onSelect;
  });

  return {
    selection,
    onSelectionChange,
    trigger,
    items,
    skills,
    isLoading:
      trigger?.kind === "pull-request"
        ? pullRequestSearch.isPending
        : trigger?.kind === "issue"
          ? issueSearch.isPending || debouncedIssueQuery !== issueQuery
          : pathSearch.isPending,
    error:
      trigger?.kind === "issue"
        ? pullRequestProjectId === null
          ? gt("Issues are unavailable for this project.")
          : issueSearch.error
        : trigger?.kind === "pull-request"
          ? pullRequestProjectId === null || pullRequestRepository === null
            ? gt("Pull requests are unavailable for this project.")
            : pullRequestSearch.error
          : trigger?.kind === "slash-command" && managedTextCatalog.error !== null
            ? gt("Managed commands and snippets couldn't be loaded. {error}", {
                error: managedTextCatalog.error,
              })
            : trigger?.kind === "skill" && managedSkillCatalog.error !== null
              ? gt("Managed skills couldn't be loaded. {error}", {
                  error: managedSkillCatalog.error,
                })
              : null,
    onRetry:
      trigger?.kind === "issue" && issueSearch.error !== null
        ? issueSearch.refresh
        : trigger?.kind === "slash-command" && managedTextCatalog.error !== null
          ? managedTextCatalog.refresh
          : trigger?.kind === "skill" && managedSkillCatalog.error !== null
            ? managedSkillCatalog.refresh
            : null,
    onSelect,
  };
}
