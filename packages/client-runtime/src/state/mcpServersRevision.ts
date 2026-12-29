import type { EnvironmentId } from "@xcode/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

/**
 * Bumped after an environment's MCP sign-ins or its servers in Resources change, which settings
 * don't record. Queries that show sign-in state or icons read it.
 */
export const mcpServersRevision = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(0).pipe(Atom.keepAlive),
);

export const bumpMcpServersRevision = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
) => registry.update(mcpServersRevision(environmentId), (count) => count + 1);
