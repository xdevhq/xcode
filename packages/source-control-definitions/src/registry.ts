import * as AzureDevOps from "@xcode/source-control-azure-devops/shared/definition";
import * as Bitbucket from "@xcode/source-control-bitbucket/shared/definition";
import { makeSourceControlDefinitionRegistry } from "@xcode/source-control-core/shared/definition";
import * as CursorOrigin from "@xcode/source-control-cursor-origin/shared/definition";
import * as Forgejo from "@xcode/source-control-forgejo/shared/definition";
import * as GitCafe from "@xcode/source-control-gitcafe/shared/definition";
import * as GitHub from "@xcode/source-control-github/shared/definition";
import * as GitLab from "@xcode/source-control-gitlab/shared/definition";
import * as TanStackSource from "@xcode/source-control-tanstack-source/shared/definition";
import * as BitbucketDataCenter from "@xcode/source-control-bitbucket-data-center/shared/definition";

export { canonicalizePullRequestUrl as canonicalizeGitCafePullRequestUrl } from "@xcode/source-control-gitcafe/shared/definition";

/**
 * GitHub comes first as the client default for unknown hosts. GitCafe, TanStack Source and Origin
 * claim URLs first: GitHub and Forgejo accept the same routes on any hostname. GitLab's `/-/` routes
 * claim before GitHub's, which a nested project path can also match. TanStack Source is a
 * private beta: every reader knows its URLs, and only a server with its flag on offers the forge.
 */
export const builtInSourceControlDefinitions = makeSourceControlDefinitionRegistry(
  [
    GitHub.definition,
    CursorOrigin.definition,
    GitLab.definition,
    GitCafe.definition,
    TanStackSource.definition,
    Forgejo.definition,
    Bitbucket.definition,
    BitbucketDataCenter.definition,
    AzureDevOps.definition,
  ],
  {
    claimChangeRequestUrlsFirst: [
      GitCafe.definition.kind,
      TanStackSource.definition.kind,
      CursorOrigin.definition.kind,
      AzureDevOps.definition.kind,
      GitLab.definition.kind,
    ],
    recognizeRemotesIn: [
      GitCafe.definition.kind,
      TanStackSource.definition.kind,
      CursorOrigin.definition.kind,
      Forgejo.definition.kind,
      GitHub.definition.kind,
      GitLab.definition.kind,
      AzureDevOps.definition.kind,
      // Bitbucket Cloud also claims self-hosted names, for a server too old to tell them apart.
      BitbucketDataCenter.definition.kind,
      Bitbucket.definition.kind,
    ],
  },
);
