import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const TRANSPORT_FILE = /\/apps\/server\/src\/(?:ws\.ts|mcp\/.+\.ts)$/u;
const TEST_FILE = /\.(?:test|spec)\.ts$/u;
const MODULE_NAME = /\/(\w+)\.ts$/u;

/** Services no transport reads or writes through. */
const RAW_SERVICES = new Set(["GitVcsDriver", "GitManager", "VcsProvisioningService"]);
/**
 * Changes `CheckoutActions` wraps with the busy-checkout check and a status refresh. Creating and
 * removing worktrees is left out: the MCP handoff binds a thread to one and rolls it back itself.
 */
const GUARDED_ACTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    "GitWorkflowService",
    new Set([
      "commitStaged",
      "createPullRequest",
      "createRef",
      "mutateIndex",
      "preparePullRequestThread",
      "pullCurrentBranch",
      "runStackedAction",
      "switchRef",
    ]),
  ],
  ["SourceControlRepositoryService", new Set(["publishRepository"])],
]);

const nodeOf = (node: unknown) => Option.getOrUndefined(unwrapExpression(node));
const nameOf = (node: unknown) => Option.getOrUndefined(getPropertyName(node));

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Keep WebSocket and MCP handlers on CheckoutActions and GitWorkflowService, so no transport skips the checks the others make.",
    },
  },
  create(context) {
    const filename = context.filename.replaceAll("\\", "/");
    if (!TRANSPORT_FILE.test(filename) || TEST_FILE.test(filename)) return {};
    /** Local names of service modules, and of service tags imported by name. */
    const modules = new Map<string, string>();
    const tags = new Map<string, string>();

    const reportRaw = (node: ESTree.Node, service: string) =>
      context.report({
        node,
        message: `Transports must not use ${service}. Read through GitWorkflowService and change a checkout through CheckoutActions.`,
      });
    const reportAction = (node: ESTree.Node, service: string, action: string | undefined) => {
      if (action === undefined || !GUARDED_ACTIONS.get(service)?.has(action)) return;
      context.report({
        node,
        message: `Call CheckoutActions for ${action}: ${service} does not check for working threads or tell clients the status changed.`,
      });
    };

    /** The service whose tag this expression names, such as `Git.GitWorkflowService`. */
    const tagged = (node: unknown): string | undefined => {
      const expression = nodeOf(node);
      if (expression?.type === "Identifier") return tags.get(expression.name);
      if (expression?.type !== "MemberExpression") return undefined;
      const object = nodeOf(expression.object);
      const service = object?.type === "Identifier" ? modules.get(object.name) : undefined;
      return service !== undefined && nameOf(expression.property) === service ? service : undefined;
    };
    const yielded = (node: unknown): string | undefined => {
      const expression = nodeOf(node);
      return expression?.type === "YieldExpression" ? tagged(expression.argument) : undefined;
    };

    /** Reports guarded actions taken off `pattern`, which holds the service. */
    const checkHolder = (declaration: ESTree.Node, pattern: ESTree.Node, service: string) => {
      if (pattern.type === "ObjectPattern") {
        for (const property of pattern.properties) {
          if (property.type === "Property") {
            reportAction(property, service, nameOf(property.key));
          }
        }
        return;
      }
      if (pattern.type !== "Identifier") return;
      const variable = context.sourceCode
        .getDeclaredVariables(declaration)
        .find(({ name }) => name === pattern.name);
      for (const { identifier } of variable?.references ?? []) {
        const parent = identifier.parent;
        if (parent?.type === "MemberExpression" && parent.object === identifier) {
          reportAction(parent, service, nameOf(parent.property));
        } else if (parent?.type === "VariableDeclarator" && parent.init === identifier) {
          checkHolder(parent, parent.id, service);
        }
      }
    };
    /** `flatMap((git) => …)`: the first callback of a call receives the service. */
    const checkCallback = (node: unknown, service: string) => {
      const callback = nodeOf(node);
      if (callback?.type !== "ArrowFunctionExpression" && callback?.type !== "FunctionExpression")
        return;
      const parameter = callback.params[0];
      if (parameter !== undefined) checkHolder(callback, parameter, service);
    };

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") return;
        const service = MODULE_NAME.exec(node.source.value)?.[1];
        if (service === undefined || !(RAW_SERVICES.has(service) || GUARDED_ACTIONS.has(service)))
          return;
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportNamespaceSpecifier") {
            modules.set(specifier.local.name, service);
          } else if (
            specifier.type === "ImportSpecifier" &&
            specifier.importKind !== "type" &&
            nameOf(specifier.imported) === service
          ) {
            tags.set(specifier.local.name, service);
            if (RAW_SERVICES.has(service)) reportRaw(specifier, service);
          }
        }
      },
      VariableDeclarator(node) {
        const service = yielded(node.init);
        if (service !== undefined) checkHolder(node, node.id, service);
      },
      MemberExpression(node) {
        const service = tagged(node);
        if (service !== undefined && RAW_SERVICES.has(service)) {
          reportRaw(node, service);
          return;
        }
        const held = yielded(node.object);
        if (held !== undefined) reportAction(node, held, nameOf(node.property));
      },
      CallExpression(node) {
        const callee = nodeOf(node.callee);
        if (callee?.type === "MemberExpression" && nameOf(callee.property) === "pipe") {
          const service = tagged(callee.object);
          const step = nodeOf(node.arguments[0]);
          if (service !== undefined && step?.type === "CallExpression") {
            checkCallback(step.arguments[0], service);
          }
          return;
        }
        const service = tagged(node.arguments[0]);
        if (service !== undefined) checkCallback(node.arguments[1], service);
      },
    };
  },
});
