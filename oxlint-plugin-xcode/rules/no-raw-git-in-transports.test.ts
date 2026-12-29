import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const transport = createOxlintRuleHarness("xcode/no-raw-git-in-transports", {
  filename: "apps/server/src/mcp/toolkits/example/handlers.ts",
});
const service = createOxlintRuleHarness("xcode/no-raw-git-in-transports", {
  filename: "apps/server/src/git/Example.ts",
});
const reports = (count: number, message: RegExp) => (output: string) => {
  assert.lengthOf(output.match(/no-raw-git-in-transports/gu) ?? [], count);
  assert.match(output, message);
};

describe("xcode/no-raw-git-in-transports", () => {
  transport.valid(
    "allows reads, changes through CheckoutActions under any name, and types",
    `
      import * as CheckoutActions from "../../../git/CheckoutActions.ts";
      import * as GitManager from "../../../git/GitManager.ts";
      import * as GitWorkflowService from "../../../git/GitWorkflowService.ts";
      import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
      export const isUnapproved = Schema.is(GitManager.GitPushHooksUnapprovedError);
      export const read = function* () {
        const git = yield* GitWorkflowService.GitWorkflowService;
        const driver: GitVcsDriver.GitVcsDriver["Service"] | undefined = undefined;
        return yield* git.listRefs({ cwd: "/repo" });
      };
      export const change = function* () {
        const git = yield* CheckoutActions.CheckoutActions;
        return yield* git.switchRef({ cwd: "/repo", refName: "main" });
      };
    `,
  );

  service.valid(
    "leaves domain services alone",
    `
      import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
      export const run = function* () {
        return yield* GitVcsDriver.GitVcsDriver;
      };
    `,
  );

  transport.invalid(
    "reports a raw service however it is imported",
    `
      import * as Driver from "../../../vcs/GitVcsDriver.ts";
      import { GitManager as Manager } from "../../../git/GitManager.ts";
      export const run = function* () {
        return [yield* Driver.GitVcsDriver, yield* Manager];
      };
    `,
    reports(2, /Transports must not use GitVcsDriver/),
  );

  transport.invalid(
    "reports a guarded change however the service is held",
    `
      import * as Git from "../../../git/GitWorkflowService.ts";
      export const run = function* () {
        const git = yield* Git.GitWorkflowService;
        const same = git;
        const { switchRef } = yield* Git.GitWorkflowService;
        yield* git.createRef({ cwd: "/repo", refName: "a" });
        yield* same.mutateIndex({});
        yield* (yield* Git.GitWorkflowService).pullCurrentBranch("/repo");
        return switchRef;
      };
      export const piped = Git.GitWorkflowService.pipe(
        Effect.flatMap((service) => service.commitStaged({})),
      );
      export const mapped = Effect.flatMap(Git.GitWorkflowService, (service) =>
        service.createPullRequest({}),
      );
    `,
    reports(6, /Call CheckoutActions for switchRef/),
  );

  transport.invalid(
    "reports publishing past CheckoutActions",
    `
      import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
      export const run = function* () {
        const repositories = yield* Repositories.SourceControlRepositoryService;
        yield* repositories.lookupRepository({});
        return yield* repositories.publishRepository({});
      };
    `,
    reports(1, /Call CheckoutActions for publishRepository/),
  );
});
