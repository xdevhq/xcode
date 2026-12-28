import { msg, useGT, useMessages } from "gt-react";
import { composerIssueItems } from "@xcode/client-runtime/composerIssueItems";
import { managedSkillMenuItems, managedTextMenuItems } from "~/managedComposerResources";
import {
  issueSearchEnvironment,
  managedTextEnvironment,
  resourceCatalogInput,
  skillsEnvironment,
  useComposerResourceSubscriptions,
} from "~/state/resources";
import {
  legacyThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "@xcode/client-runtime/thread-pull-requests";
import {
  matchComposerEnvironmentItems,
  matchComposerProjectItems,
  matchComposerThreadItems,
} from "@xcode/client-runtime/composerThreadItems";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import type {
  EnvironmentId,
  ProjectId,
  HarnessDriverKind,
  HarnessInstanceId,
  PullRequestListInput,
  ServerHarness,
  ThreadId,
  ThreadPullRequestLink,
} from "@xcode/contracts";
import {
  composerPullRequestsFromLinks,
  filterComposerPullRequestMatches,
  withLinkedComposerPullRequestsFirst,
} from "@xcode/shared/composerPullRequestMatches";
import { formatHarnessSkillDisplayName } from "@xcode/shared/inlineSkills";
import type { ComposerTrigger } from "../../composer-logic";
import type { DraftId } from "../../composerDraftStore";
import { basenameOfPath } from "../../pierre-icons";
import {
  dedupeSlashMenuItems,
  getHarnessSkillsForSlashMenu,
  getHarnessSlashCommandsForSlashMenu,
} from "@xcode/client-runtime/harnessSkills";
import { searchHarnessSkills } from "../../harnessSkillSearch";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { useEnvironmentIdentities, useEnvironmentMachines } from "~/state/environments";
import { offersLinkedEnvironmentsAtom } from "~/state/peerLinks";
import {
  pullRequestEnvironment,
  usePullRequestList,
  type EnvironmentQueryTarget,
} from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { useComposerPathSearch, useDebouncedValue, useThreadSearch } from "~/state/queries";
import { matchesPullRequestQuery } from "@xcode/shared/pullRequestComposerTrigger";
import { rankPullRequestMatches } from "../pullRequest/pullRequestList.logic";
import type { ComposerCommandItem } from "./ComposerCommandMenu";
import { matchComposerModelItems } from "./composerModelMentions";
import type { ModelEsque } from "./harnessIconUtils";
import type { HarnessInstanceEntry } from "../../harnessInstances";
import {
  searchSlashCommandItems,
  slashCommandItemsForPromptPosition,
} from "./composerSlashCommandSearch";
import { threadOpens } from "~/state/threadOpens";
import { projectPanelPath } from "@xcode/client-runtime/project-entry-path";
import {
  composerSearchQuery,
  settleComposerSearch,
} from "@xcode/client-runtime/composer-editor/trigger-continuation";

const COMPOSER_PULL_REQUEST_LIST_LIMIT = 99;
const COMPOSER_PULL_REQUEST_RESULT_LIMIT = 12;
// React Compiler will not cache `items` around inline gt`` calls, which re-rendered every row per keypress.
const MODEL_COMMAND_DESCRIPTION = msg("Switch response model for this thread");
const SECRET_COMMAND_DESCRIPTION = msg("Add a key or password, kept out of chat");
const SIDE_COMMAND_DESCRIPTION = msg("Ask a side question in a new side chat");
const BTW_COMMAND_DESCRIPTION = msg("Same as /side");
const FORK_COMMAND_DESCRIPTION = msg("Fork from the last response");
const CLEAR_COMMAND_DESCRIPTION = msg("Start a fresh session; earlier messages stay visible");
const EMPTY_PULL_REQUEST_LIST_TARGETS: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>> =
  [];

/** Builds the @, /, $ and # suggestion lists, running the searches each trigger needs. */
export function useComposerMenuItems({
  composerTrigger,
  resourceProjectId,
  resourceThreadId,
  harnessInstanceId,
  environmentId,
  linkedEnvironments,
  gitCwd,
  activeThreadId,
  pullRequestProjectId,
  pullRequestRepository,
  threadPullRequests,
  sideChatAvailable,
  sideChatDisabledReason,
  freshSessionAvailable,
  forkAvailable,
  secretAvailable,
  compactSlashCommandAvailable,
  slashCommandAtPromptStart,
  selectedHarness,
  selectedHarnessSkills,
  selectedHarnessSlashCommands,
  showSkillsInSlashMenu,
  workspaceSkillsScanning,
  questionAttachmentTarget,
  modelMentions,
}: {
  readonly resourceProjectId: ProjectId | null;
  readonly resourceThreadId: ThreadId | null;
  readonly harnessInstanceId: HarnessInstanceId | null;
  readonly composerTrigger: ComposerTrigger | null;
  readonly environmentId: EnvironmentId;
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
  readonly gitCwd: string | null;
  readonly activeThreadId: ThreadId | null;
  readonly pullRequestProjectId: ProjectId | null;
  readonly pullRequestRepository: string | null;
  readonly threadPullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly sideChatAvailable: boolean;
  readonly sideChatDisabledReason: string | null;
  readonly freshSessionAvailable: boolean;
  readonly forkAvailable: boolean;
  readonly secretAvailable: boolean;
  readonly compactSlashCommandAvailable: boolean;
  readonly slashCommandAtPromptStart: boolean;
  readonly selectedHarness: HarnessDriverKind;
  readonly selectedHarnessSkills: ServerHarness["skills"];
  readonly selectedHarnessSlashCommands: ServerHarness["slashCommands"];
  readonly showSkillsInSlashMenu: boolean;
  readonly workspaceSkillsScanning: boolean;
  readonly questionAttachmentTarget: DraftId | null;
  readonly modelMentions: {
    readonly instanceEntries: ReadonlyArray<HarnessInstanceEntry>;
    readonly modelOptionsByInstance: ReadonlyMap<HarnessInstanceId, ReadonlyArray<ModelEsque>>;
    readonly preferences: Parameters<typeof matchComposerModelItems>[0]["preferences"];
  };
}) {
  const gt = useGT();
  const messages = useMessages();
  // Thread mentions rank by recency as of when the composer mounted.
  const [now] = useState(() => Date.now());
  const composerTriggerKind = composerTrigger?.kind ?? null;
  const pathTriggerQuery =
    composerTrigger?.kind === "path" ? composerSearchQuery(composerTrigger) : "";
  const pullRequestTriggerQuery =
    composerTrigger?.kind === "pull-request" ? composerTrigger.query : "";
  const pullRequestTextQuery =
    composerTriggerKind === "pull-request" &&
    pullRequestTriggerQuery.length > 0 &&
    !/^\d+$/u.test(pullRequestTriggerQuery)
      ? pullRequestTriggerQuery
      : null;
  const debouncedPullRequestTextQuery = useDebouncedValue(pullRequestTextQuery, 180);
  const settledPullRequestTextQuery =
    pullRequestTextQuery === debouncedPullRequestTextQuery ? pullRequestTextQuery : null;
  const isPathTrigger = composerTriggerKind === "path";
  const environmentThreadShells = useVisibleThreadShells(isPathTrigger);
  const projects = useProjects();
  // Mounts older settled threads matching the mention, here and on linked machines, which shells
  // may leave out.
  const { isPending: isThreadSearchPending } = useThreadSearch(
    isPathTrigger ? [environmentId, ...linkedEnvironments.keys()] : [],
    pathTriggerQuery,
    { titlesOnly: true },
  );
  // The user's machines feed `@` machine matches; the catalog summary is cheap and stable.
  const environmentIdentities = useEnvironmentIdentities();
  const environmentMachines = useEnvironmentMachines();
  const offersMachines = useAtomValue(offersLinkedEnvironmentsAtom(environmentId));
  const workspaceEntries = useComposerPathSearch(
    {
      environmentId,
      cwd: isPathTrigger ? gitCwd : null,
      query: isPathTrigger ? pathTriggerQuery : null,
    },
    messages,
  );

  const pullRequestListTargets =
    composerTriggerKind !== "pull-request" ||
    pullRequestProjectId === null ||
    (pullRequestTextQuery !== null && settledPullRequestTextQuery === null)
      ? EMPTY_PULL_REQUEST_LIST_TARGETS
      : [
          {
            environmentId,
            input: {
              state: "all" as const,
              projectId: pullRequestProjectId,
              limit: COMPOSER_PULL_REQUEST_LIST_LIMIT,
              ...(settledPullRequestTextQuery === null
                ? {}
                : { query: settledPullRequestTextQuery }),
            },
          },
        ];
  const pullRequestLookup = usePullRequestList(pullRequestListTargets);
  const pullRequestTriggerNumber = (() => {
    if (composerTrigger?.kind !== "pull-request" || composerTrigger.query.length === 0) {
      return null;
    }
    const number = Number(composerTrigger.query);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
  })();
  const debouncedPullRequestNumber = useDebouncedValue(pullRequestTriggerNumber, 180);
  const settledPullRequestNumber =
    pullRequestTriggerNumber === debouncedPullRequestNumber ? pullRequestTriggerNumber : null;
  const recentHasExactPullRequest =
    settledPullRequestNumber !== null &&
    pullRequestLookup.data?.entries.some(
      (entry) =>
        entry.projectId === pullRequestProjectId &&
        entry.repository.trim().toLowerCase() === pullRequestRepository?.trim().toLowerCase() &&
        entry.number === settledPullRequestNumber,
    ) === true;
  const exactPullRequestLookup = useEnvironmentQuery(
    settledPullRequestNumber === null ||
      pullRequestProjectId === null ||
      pullRequestRepository === null ||
      recentHasExactPullRequest
      ? null
      : pullRequestEnvironment.detail({
          environmentId,
          input: {
            projectId: pullRequestProjectId,
            repository: pullRequestRepository,
            number: settledPullRequestNumber,
          },
        }),
  );

  const linkedPullRequests =
    pullRequestProjectId === null
      ? []
      : composerPullRequestsFromLinks(threadPullRequests ?? [], pullRequestProjectId);

  const resourceTarget = {
    environmentId,
    ...(resourceProjectId === null ? {} : { projectId: resourceProjectId }),
    ...(resourceThreadId === null ? {} : { threadId: resourceThreadId }),
  };
  const resourceCatalogScope = resourceCatalogInput(resourceTarget);
  // Open menus follow catalog edits made elsewhere instead of offering a stale list.
  useComposerResourceSubscriptions(
    composerTriggerKind === "slash-command" || composerTriggerKind === "skill"
      ? {
          target: resourceTarget,
          kind: composerTriggerKind === "skill" ? "skills" : "text",
          ...(composerTriggerKind === "skill" && harnessInstanceId
            ? { harnessInstanceId: harnessInstanceId }
            : {}),
        }
      : null,
  );
  const managedTextCatalog = useEnvironmentQuery(
    composerTriggerKind === "slash-command"
      ? managedTextEnvironment.catalog({ environmentId, input: resourceCatalogScope })
      : null,
  );
  const managedSkillCatalog = useEnvironmentQuery(
    composerTriggerKind === "skill"
      ? skillsEnvironment.catalog({
          environmentId,
          input: {
            ...resourceCatalogScope,
            ...(harnessInstanceId ? { harnessInstanceId: harnessInstanceId } : {}),
          },
        })
      : null,
  );
  const issueTriggerQuery = composerTrigger?.kind === "issue" ? composerTrigger.query : null;
  const debouncedIssueQuery = useDebouncedValue(issueTriggerQuery, 180);
  const settledIssueQuery = issueTriggerQuery === debouncedIssueQuery ? issueTriggerQuery : null;
  const issueLookup = useEnvironmentQuery(
    settledIssueQuery === null || pullRequestProjectId === null
      ? null
      : issueSearchEnvironment.search({
          environmentId,
          input: { projectId: pullRequestProjectId, query: settledIssueQuery },
        }),
  );

  const mentionableEnvironments = environmentIdentities.map((identity) => ({
    ...identity,
    machine: environmentMachines.get(identity.environmentId) ?? ("server" as const),
  }));

  const results = ((): ComposerCommandItem[] => {
    if (!composerTrigger) return [];
    if (composerTrigger.kind === "path") {
      return [
        ...matchComposerThreadItems(
          {
            shells: environmentThreadShells,
            environmentId,
            linkedEnvironments,
            excludeThreadId: activeThreadId,
            query: pathTriggerQuery,
            now,
            threadOpens,
          },
          messages,
        ),
        // An answer to an agent's question carries thread links, not machines.
        ...(questionAttachmentTarget === null && offersMachines
          ? matchComposerEnvironmentItems(
              {
                environments: mentionableEnvironments,
                linkedEnvironments,
                environmentId,
                query: pathTriggerQuery,
              },
              messages,
            )
          : []),
        ...matchComposerModelItems({
          instanceEntries: modelMentions.instanceEntries,
          modelOptionsByInstance: modelMentions.modelOptionsByInstance,
          preferences: modelMentions.preferences,
          query: pathTriggerQuery,
        }),
        ...matchComposerProjectItems({
          projects,
          environmentId,
          query: pathTriggerQuery,
        }).map((item) => ({
          ...item,
          pathKind: "directory" as const,
          searchTarget: { environmentId, cwd: gitCwd, query: pathTriggerQuery.trim() },
        })),
        ...workspaceEntries.entries.map((entry) => ({
          id: `path:${entry.kind}:${entry.path}`,
          type: "path" as const,
          path: projectPanelPath(entry.path),
          pathKind: entry.kind,
          searchTarget: workspaceEntries.searchedTarget,
          label: basenameOfPath(entry.path).normalize("NFC"),
          description: entry.path
            .slice(0, Math.max(0, entry.path.lastIndexOf("/")))
            .normalize("NFC"),
        })),
      ];
    }
    if (composerTrigger.kind === "slash-command") {
      const builtInSlashCommandItems = [
        {
          id: "slash:model",
          type: "slash-command",
          command: "model",
          label: "/model",
          description: messages(MODEL_COMMAND_DESCRIPTION),
        },
        ...(secretAvailable
          ? ([
              {
                id: "slash:secret",
                type: "slash-command",
                command: "secret",
                label: "/secret",
                description: messages(SECRET_COMMAND_DESCRIPTION),
              },
            ] as const)
          : []),
        ...(sideChatAvailable
          ? ([
              {
                id: "slash:side",
                type: "slash-command",
                command: "side",
                label: "/side",
                description: sideChatDisabledReason ?? messages(SIDE_COMMAND_DESCRIPTION),
              },
              {
                id: "slash:btw",
                type: "slash-command",
                command: "btw",
                label: "/btw",
                description: sideChatDisabledReason ?? messages(BTW_COMMAND_DESCRIPTION),
              },
            ] as const)
          : []),
        ...(forkAvailable
          ? ([
              {
                id: "slash:fork",
                type: "slash-command",
                command: "fork",
                label: "/fork",
                description: messages(FORK_COMMAND_DESCRIPTION),
              },
            ] as const)
          : []),
        ...(freshSessionAvailable
          ? ([
              {
                id: "slash:clear",
                type: "slash-command",
                command: "clear",
                label: "/clear",
                description: messages(CLEAR_COMMAND_DESCRIPTION),
              },
            ] as const)
          : []),
      ] satisfies ReadonlyArray<Extract<ComposerCommandItem, { type: "slash-command" }>>;
      const slashMenuSkills = getHarnessSkillsForSlashMenu(
        selectedHarnessSkills,
        showSkillsInSlashMenu,
      );
      const harnessSlashCommandItems = getHarnessSlashCommandsForSlashMenu(
        selectedHarnessSlashCommands,
        selectedHarnessSkills,
        selectedHarness,
        showSkillsInSlashMenu,
      ).map((command) => ({
        id: `harness-slash-command:${selectedHarness}:${command.name}`,
        type: "harness-slash-command" as const,
        harness: selectedHarness,
        command,
        label: `/${command.name}`,
        description: command.description ?? command.input?.hint ?? gt`Run harness command`,
      }));
      const query = composerTrigger.query.trim().toLowerCase();
      const skillItems = slashMenuSkills.map((skill) => ({
        id: `skill:${selectedHarness}:${skill.name}`,
        type: "skill" as const,
        harness: selectedHarness,
        skill,
        label: `/skill:${skill.name}`,
        description:
          skill.shortDescription ??
          skill.description ??
          (skill.scope ? gt`${{ scope: skill.scope }} skill` : ""),
      }));
      // X Code's `/clear` replaces the provider's, which would clear a session X Code still treats as live.
      const visibleHarnessSlashCommandItems = harnessSlashCommandItems.filter(
        (item) =>
          (item.command.name !== "compact" || compactSlashCommandAvailable) &&
          item.command.name !== "fork" &&
          (item.command.name !== "clear" || !freshSessionAvailable),
      );
      const slashCommandItems = slashCommandItemsForPromptPosition(
        [...builtInSlashCommandItems, ...visibleHarnessSlashCommandItems, ...skillItems],
        slashCommandAtPromptStart,
      );
      const managedItems = managedTextMenuItems({
        entries: managedTextCatalog.data?.entries ?? [],
        query: composerTrigger.query,
        nativeCommandNames: selectedHarnessSlashCommands.map((command) => command.name),
      }).map((item) => ({
        id: item.id,
        type: "managed-text" as const,
        entry: item.entry,
        collidesWithNative: item.collidesWithNative,
        label: `/${item.entry.key}`,
        description:
          item.entry.name ??
          (item.entry.kind === "command" ? gt`Expands into the draft` : gt`Inserts text`),
      }));
      return [
        ...dedupeSlashMenuItems(searchSlashCommandItems(slashCommandItems, query)),
        ...managedItems,
      ];
    }
    if (composerTrigger.kind === "issue") {
      return issueLookup.data === null || settledIssueQuery === null
        ? []
        : composerIssueItems(issueLookup.data).map((item) => ({
            id: item.id,
            type: "issue" as const,
            issue: item.issue,
            label: `#${item.issue.number}`,
            description: item.issue.title,
          }));
    }
    if (composerTrigger.kind === "skill") {
      const managedSkills = managedSkillMenuItems({
        entries: managedSkillCatalog.data?.entries ?? [],
        query: composerTrigger.query,
        nativeSkillNames: selectedHarnessSkills.map((skill) => skill.name),
      }).map((item) => ({
        id: item.id,
        type: "managed-skill" as const,
        entry: item.entry,
        collidesWithNative: item.collidesWithNative,
        label: item.entry.name,
        description: gt`Adds its ${{ scope: item.entry.scope }} instructions to the message`,
      }));
      return [
        ...searchHarnessSkills(selectedHarnessSkills, composerTrigger.query).map((skill) => ({
          id: `skill:${selectedHarness}:${skill.name}`,
          type: "skill" as const,
          harness: selectedHarness,
          skill,
          label: formatHarnessSkillDisplayName(skill),
          description:
            skill.shortDescription ??
            skill.description ??
            (skill.scope ? gt`${{ scope: skill.scope }} skill` : gt`Run harness skill`),
        })),
        ...managedSkills,
      ];
    }
    if (
      composerTrigger.kind === "pull-request" &&
      pullRequestProjectId !== null &&
      pullRequestRepository !== null
    ) {
      const exactPullRequest =
        exactPullRequestLookup.data?.number === pullRequestTriggerNumber
          ? [
              {
                ...exactPullRequestLookup.data,
                // Only the host: the URL's full repository path would not match the project's selector.
                host: legacyThreadPullRequestKey(exactPullRequestLookup.data).host,
              },
            ]
          : [];
      const matches = /^\d*$/u.test(composerTrigger.query)
        ? filterComposerPullRequestMatches({
            keyOf: threadPullRequestKeyOf,
            entries: [...exactPullRequest, ...(pullRequestLookup.data?.entries ?? [])],
            linked: linkedPullRequests,
            projectId: pullRequestProjectId,
            repository: pullRequestRepository,
            query: composerTrigger.query,
            limit: COMPOSER_PULL_REQUEST_RESULT_LIMIT,
          })
        : withLinkedComposerPullRequestsFirst({
            keyOf: threadPullRequestKeyOf,
            matches: rankPullRequestMatches(
              (pullRequestLookup.data?.entries ?? []).filter((entry) => {
                if (
                  entry.projectId !== pullRequestProjectId ||
                  entry.repository.trim().toLowerCase() !==
                    pullRequestRepository.trim().toLowerCase()
                ) {
                  return false;
                }
                const provider = pullRequestLookup.data?.providers.find(
                  (candidate) => candidate.host === entry.host,
                );
                return (
                  provider?.searchesOnHost === true ||
                  matchesPullRequestQuery(entry, composerTrigger.query)
                );
              }),
              composerTrigger.query,
            ),
            linked: linkedPullRequests,
            query: composerTrigger.query,
            limit: COMPOSER_PULL_REQUEST_RESULT_LIMIT,
          });
      return matches.map((pullRequest) => ({
        id: `pull-request:${pullRequest.projectId}:${threadPullRequestKeyOf(pullRequest)}`,
        type: "pull-request",
        pullRequest: {
          number: pullRequest.number,
          title: pullRequest.title,
          url: pullRequest.url,
          headBranch: pullRequest.headBranch,
          baseBranch: pullRequest.baseBranch,
          state: pullRequest.state,
          isDraft: pullRequest.isDraft,
        },
        label: `#${pullRequest.number}`,
        description:
          pullRequest.repository.trim().toLowerCase() === pullRequestRepository.trim().toLowerCase()
            ? pullRequest.title
            : `${pullRequest.repository} · ${pullRequest.title}`,
      }));
    }
    return [];
  })();
  const { items, trigger: settledTrigger } = settleComposerSearch({
    trigger: composerTrigger,
    results,
    isPending: workspaceEntries.isPending || isThreadSearchPending,
  });
  const isLoading =
    (composerTriggerKind === "path" && workspaceEntries.isPending) ||
    (composerTriggerKind === "issue" &&
      pullRequestProjectId !== null &&
      (issueLookup.isPending || issueTriggerQuery !== debouncedIssueQuery)) ||
    ((composerTriggerKind === "skill" || composerTriggerKind === "slash-command") &&
      workspaceSkillsScanning) ||
    (composerTriggerKind === "pull-request" &&
      pullRequestProjectId !== null &&
      pullRequestRepository !== null &&
      (pullRequestLookup.isPending ||
        pullRequestTextQuery !== debouncedPullRequestTextQuery ||
        pullRequestTriggerNumber !== debouncedPullRequestNumber ||
        exactPullRequestLookup.isPending));
  const emptyState = (() => {
    if (composerTriggerKind === "issue") {
      if (pullRequestProjectId === null) return gt`Issues are not available for this project.`;
      if (issueLookup.error !== null) return gt`Issues could not be searched for this project.`;
      return issueTriggerQuery
        ? gt`No issue matches ${{ query: issueTriggerQuery }}.`
        : gt`Type after #issue: to search this repository's issues.`;
    }
    if (composerTriggerKind === "skill") {
      if (managedSkillCatalog.error !== null)
        return gt`Managed skills couldn't be loaded. ${{ error: String(managedSkillCatalog.error) }}`;
      return gt`No skills found. Try / to browse harness commands.`;
    }
    if (composerTriggerKind === "slash-command" && managedTextCatalog.error !== null) {
      return gt`Managed commands couldn't be loaded. ${{ error: String(managedTextCatalog.error) }}`;
    }
    if (composerTriggerKind === "pull-request") {
      if (pullRequestProjectId === null || pullRequestRepository === null) {
        return gt`Pull requests are not available for this project.`;
      }
      if (
        pullRequestLookup.error !== null ||
        pullRequestLookup.data?.errors.some((error) => error.projectId === pullRequestProjectId)
      ) {
        return gt`Pull requests could not be read for this project.`;
      }
      return composerTrigger?.query
        ? gt`No pull request matches ${{ query: composerTrigger.query }}.`
        : gt`No pull requests found in this repository.`;
    }
    return composerTriggerKind === "path"
      ? gt`No matching files or folders.`
      : gt`No matching command.`;
  })();

  return { items, settledTrigger, isLoading, emptyState, resourceTarget };
}
