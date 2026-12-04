import type { AssetResource } from "@xcode/contracts";
import { ownedOmpSessionDirectory } from "@xcode/harness-omp/server";
import { isOmpArtifactId, ompArtifactReferences } from "@xcode/shared/ompEval";
import { isNetworkPath } from "@xcode/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ServerConfig } from "../config.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

export const resolveHarnessOutputArtifact = Effect.fn("HarnessOutputArtifacts.resolve")(
  function* (resource: Extract<AssetResource, { _tag: "harness-output-artifact" }>) {
    if (!isOmpArtifactId(resource.artifactId)) return null;
    const orchestrator = yield* OrchestratorV2;
    const item = yield* orchestrator.getTurnItem({
      threadId: resource.threadId,
      itemId: resource.turnItemId,
    });
    if (
      !item ||
      item.type !== "dynamic_tool" ||
      item.threadId !== resource.threadId ||
      item.nativeItemRef?.driver !== "omp" ||
      !item.harnessThreadId ||
      !ompArtifactReferences(item.output).some((ref) => ref.id === resource.artifactId)
    )
      return null;
    const records = yield* orchestrator.getThreadRecords(resource.threadId, [
      "harnessThreads",
      "harnessSessions",
    ]);
    const owner = records.harnessThreads.find((thread) => thread.id === item.harnessThreadId);
    if (
      records.thread.id !== resource.threadId ||
      !owner ||
      owner.driver !== "omp" ||
      owner.appThreadId !== resource.threadId ||
      owner.nativeThreadRef?.driver !== "omp" ||
      owner.nativeThreadRef.strength !== "strong"
    )
      return null;
    if (
      owner.harnessSessionId !== null &&
      !records.harnessSessions.some(
        (session) =>
          session.id === owner.harnessSessionId &&
          session.driver === "omp" &&
          session.harnessInstanceId === owner.harnessInstanceId,
      )
    )
      return null;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig;
    const nativeId = owner.nativeThreadRef.nativeId;
    if (
      typeof nativeId !== "string" ||
      !path.isAbsolute(nativeId) ||
      isNetworkPath(nativeId) ||
      !nativeId.endsWith(".jsonl")
    )
      return null;
    const root = ownedOmpSessionDirectory(config.stateDir, owner.harnessInstanceId);
    const state = yield* fs.realPath(config.stateDir);
    const canonicalRoot = yield* fs.realPath(root);
    if (canonicalRoot !== ownedOmpSessionDirectory(state, owner.harnessInstanceId)) return null;
    const journal = path.resolve(nativeId);
    const relativeRoot = isWithinRoot(path, journal, root) ? root : canonicalRoot;
    if (!isWithinRoot(path, journal, relativeRoot)) return null;
    const canonicalJournal = yield* fs.realPath(journal);
    if (
      canonicalJournal !== path.join(canonicalRoot, path.relative(relativeRoot, journal)) ||
      (yield* fs.stat(canonicalJournal)).type !== "File"
    )
      return null;
    const directory = canonicalJournal.slice(0, -".jsonl".length);
    if ((yield* fs.realPath(directory)) !== directory) return null;
    const pattern = new RegExp(`^${resource.artifactId}\\.[A-Za-z0-9_-]{1,64}\\.log$`);
    const matches = (yield* fs.readDirectory(directory)).filter((name) => pattern.test(name));
    if (matches.length !== 1) return null;
    const filePath = path.join(directory, matches[0]!);
    return (yield* fs.realPath(filePath)) === filePath ? { filePath, fileName: matches[0]! } : null;
  },
  (effect) => effect.pipe(Effect.orElseSucceed(() => null)),
);
