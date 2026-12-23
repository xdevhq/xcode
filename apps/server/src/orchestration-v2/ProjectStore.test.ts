import { assert, it } from "@effect/vitest";
import { AssistantId, EnvironmentId, EventId, ProjectId } from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as Environment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";

it.layer(ProjectStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)))(
  "ProjectStoreV2",
  (it) => {
    it.effect("keeps pin and archive times and tracked folders across later updates", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const projectId = ProjectId.make("project-organized");
        const at = "2026-03-24T00:00:00.000Z";
        const event = { aggregateKind: "project", aggregateId: projectId, occurredAt: at } as const;
        const meta = { commandId: null, causationEventId: null, correlationId: null, metadata: {} };
        const trackedFolders = [{ path: "/tmp/project-shared", name: "Shared" }];
        yield* projects.apply({
          ...event,
          ...meta,
          sequence: 1,
          eventId: EventId.make("event-organized-created"),
          type: "project.created",
          payload: {
            projectId,
            title: "Organized",
            workspaceRoot: "/tmp/project-organized",
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
        yield* projects.apply({
          ...event,
          ...meta,
          sequence: 2,
          eventId: EventId.make("event-organized-pinned"),
          type: "project.meta-updated",
          payload: { projectId, pinnedAt: at, archivedAt: at, trackedFolders, updatedAt: at },
        });
        yield* projects.apply({
          ...event,
          ...meta,
          sequence: 3,
          eventId: EventId.make("event-organized-renamed"),
          type: "project.meta-updated",
          payload: { projectId, title: "Renamed", updatedAt: at },
        });
        const project = Option.getOrNull(yield* projects.get(projectId));
        assert.strictEqual(project?.pinnedAt, at);
        assert.strictEqual(project?.archivedAt, at);
        assert.deepStrictEqual(project?.trackedFolders, trackedFolders);
      }),
    );

    it.effect(
      "finds a Windows workspace root in any letter case, preferring the exact spelling",
      () =>
        Effect.gen(function* () {
          const projects = yield* ProjectStore.ProjectStoreV2;
          const at = "2026-03-24T00:00:00.000Z";
          const create = (id: string, workspaceRoot: string, sequence: number) =>
            projects.apply({
              sequence,
              eventId: EventId.make(`event-case-${id}`),
              aggregateKind: "project",
              aggregateId: ProjectId.make(id),
              occurredAt: at,
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              type: "project.created",
              payload: {
                projectId: ProjectId.make(id),
                title: id,
                workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: at,
                updatedAt: at,
              },
            });
          const owner = (workspaceRoot: string) =>
            projects
              .findActiveByWorkspaceRoot(workspaceRoot)
              .pipe(Effect.map((row) => Option.getOrNull(row)?.projectId ?? null));

          assert.strictEqual(yield* owner("C:\\Work\\Repo"), null);
          yield* create("case-drive", "C:\\Work\\Repo", 1);
          yield* create("case-unc", "\\\\server\\Share\\Repo", 2);
          yield* create("case-posix", "/tmp/Case-Repo", 3);
          assert.strictEqual(yield* owner("C:\\Work\\Repo"), "case-drive");
          assert.strictEqual(yield* owner("c:\\work\\repo"), "case-drive");
          assert.strictEqual(yield* owner("\\\\SERVER\\share\\repo"), "case-unc");
          assert.strictEqual(yield* owner("C:\\Work\\Other"), null);
          assert.strictEqual(yield* owner("/tmp/case-repo"), null);
          // Rows already stored in two spellings each keep their own exact match.
          yield* create("case-drive-lower", "c:\\work\\repo", 4);
          assert.strictEqual(yield* owner("c:\\work\\repo"), "case-drive-lower");
          assert.strictEqual(yield* owner("C:\\Work\\Repo"), "case-drive");
        }),
    );
  },
);

const environmentId = EnvironmentId.make("project-shell-environment");
const shellLayer = ProjectStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(
    Layer.succeed(Environment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.die("unused"),
    }),
  ),
);

it.layer(shellLayer)("assistant project shells", (it) => {
  it.effect(
    "projects carry their current environment's retained owner, including archived assistants",
    () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const ordinary = ProjectId.make("ordinary-shell-project");
        const owned = ProjectId.make("owned-shell-project");
        const archived = ProjectId.make("archived-shell-project");
        const foreign = ProjectId.make("foreign-shell-project");
        for (const projectId of [ordinary, owned, archived, foreign]) {
          yield* projects.apply({
            sequence: 1,
            eventId: EventId.make(`created-${projectId}`),
            aggregateKind: "project",
            aggregateId: projectId,
            occurredAt: "2026-03-24T00:00:00.000Z",
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId,
              title: "Assistant workspace: same title for every project",
              workspaceRoot: `/tmp/${projectId}`,
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-03-24T00:00:00.000Z",
              updatedAt: "2026-03-24T00:00:00.000Z",
            },
          });
        }
        // Ownership must not depend on the assistant roster's 100-row pagination limit.
        yield* sql`WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<105)
        INSERT INTO xcode_workflow_v2_assistants
        SELECT ${environmentId},'a-'||value,'unrelated-project-'||value,'unrelated-thread-'||value,
          0,0,'active','ready',NULL,'unrelated-command-'||value,'{}' FROM n`;
        for (const [ownerEnvironment, projectId, assistantId, lifecycle] of [
          [environmentId, owned, "z-owned", "active"],
          [environmentId, archived, "z-archived", "archived"],
          ["other-environment", foreign, "z-foreign", "active"],
          ["other-environment", owned, "z-foreign-collision", "active"],
        ] as const) {
          yield* sql`INSERT INTO xcode_workflow_v2_assistants VALUES(
          ${ownerEnvironment},${assistantId},${projectId},${`thread-${assistantId}`},
          0,0,${lifecycle},'ready',NULL,${`command-${assistantId}`},'{}')`;
        }

        const shells = yield* projects.listShells({
          projectIds: [ordinary, owned, archived, foreign],
        });
        assert.strictEqual(shells.length, 4);
        const byId = new Map(shells.map((shell) => [shell.id, shell]));
        assert.strictEqual(byId.get(ordinary)?.assistantId, undefined);
        assert.strictEqual(byId.get(foreign)?.assistantId, undefined);
        assert.strictEqual(byId.get(owned)?.assistantId, AssistantId.make("z-owned"));
        assert.strictEqual(byId.get(archived)?.assistantId, AssistantId.make("z-archived"));
        assert.strictEqual(
          Option.getOrNull(yield* projects.getShell(owned))?.assistantId,
          AssistantId.make("z-owned"),
        );
        assert.strictEqual(
          Option.getOrNull(yield* projects.getShell(archived))?.assistantId,
          AssistantId.make("z-archived"),
        );
        assert.deepStrictEqual(yield* projects.listShells({ projectIds: [] }), []);
      }),
  );
});
