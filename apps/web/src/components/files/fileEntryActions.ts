import { thrownErrorMessage } from "@xcode/client-runtime/errors";
import {
  AuthFilesystemWriteScope,
  type EnvironmentId,
  type ProjectEntryOperation,
} from "@xcode/contracts";
import { runAtomCommand } from "@xcode/client-runtime/state/runtime";
import { getMessages, msg, useMessages } from "gt-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";

import { toastManager } from "~/components/ui/toast";
import type { MessageResolver } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";

export interface FileEntryActionCallbacks {
  /** Runs after the server changed something, so listings can be read again. */
  readonly onChanged: () => void;
  /** A file or folder now lives at `toPath`; open tabs follow it. */
  readonly onMoved?: (fromPath: string, toPath: string) => void;
  readonly onRemoved?: (path: string) => void;
  readonly onCreated?: (path: string, kind: "file" | "directory") => void;
}

export interface FileEntryActions {
  readonly canMutate: boolean;
  readonly create: (relativePath: string, kind: "file" | "directory") => Promise<boolean>;
  readonly move: (fromPath: string, toPath: string) => Promise<boolean>;
  readonly duplicate: (
    relativePath: string,
    isDirectory: boolean,
    exists: (path: string) => boolean,
  ) => Promise<boolean>;
  readonly trash: (relativePath: string) => Promise<boolean>;
}

export const parentPathOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
export const baseNameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const joinRelativePath = (parent: string, name: string) =>
  parent === "" ? name : `${parent}/${name}`;

/** `name copy.ext`, then `name copy 2.ext`, skipping names already present. */
export function duplicateName(
  path: string,
  isDirectory: boolean,
  exists: (path: string) => boolean,
): string {
  const parent = parentPathOf(path);
  const name = baseNameOf(path);
  const dot = isDirectory ? -1 : name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  for (let attempt = 1; ; attempt += 1) {
    const suffix = attempt === 1 ? " copy" : ` copy ${attempt}`;
    const candidate = joinRelativePath(parent, `${stem}${suffix}${extension}`);
    if (!exists(candidate)) return candidate;
  }
}

/** A name for a new entry in `parent` that no listed entry uses yet. */
export function untitledName(
  parent: string,
  kind: "file" | "directory",
  exists: (path: string) => boolean,
): string {
  const base = kind === "file" ? "untitled" : "new-folder";
  for (let attempt = 1; ; attempt += 1) {
    const candidate = joinRelativePath(parent, attempt === 1 ? base : `${base}-${attempt}`);
    if (!exists(candidate)) return candidate;
  }
}

function failureTitle(operation: ProjectEntryOperation, resolve: MessageResolver): string {
  switch (operation.type) {
    case "create":
      return operation.kind === "file"
        ? resolve(msg("Could not create the file"))
        : resolve(msg("Could not create the folder"));
    case "move":
      return resolve(msg("Could not move or rename"));
    case "copy":
      return resolve(msg("Could not duplicate"));
    case "trash":
      return resolve(msg("Could not move to trash"));
    case "restore":
      return resolve(msg("Could not restore from trash"));
  }
}

async function mutate(environmentId: EnvironmentId, cwd: string, operation: ProjectEntryOperation) {
  const result = await runAtomCommand(appAtomRegistry, projectEnvironment.mutateEntry, {
    environmentId,
    input: { cwd, operation },
  });
  if (AsyncResult.isSuccess(result)) return result.value;
  const error = Cause.squash(result.cause);
  const m = await getMessages();
  toastManager.add({
    type: "error",
    title: failureTitle(operation, m),
    description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
  });
  return null;
}

/** Create, rename, move, duplicate and trash for one workspace, with Undo after trashing. */
export function useFileEntryActions(
  environmentId: EnvironmentId,
  cwd: string,
  enabled: boolean,
  callbacks: FileEntryActionCallbacks,
): FileEntryActions {
  const m = useMessages();
  const canWrite = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const canMutate = enabled && canWrite;
  const run = async (operation: ProjectEntryOperation) => {
    if (!canMutate) return null;
    const result = await mutate(environmentId, cwd, operation);
    // A failed move already happened in the tree, so listings are read again either way.
    callbacks.onChanged();
    return result;
  };
  const restore = async (trashId: string, path: string) => {
    const result = await run({ type: "restore", trashId });
    if (result === null) return;
    toastManager.add({
      type: "success",
      title: m(msg`Restored ${{ name: baseNameOf(result.relativePath || path) }}`),
    });
  };
  return {
    canMutate,
    create: async (relativePath, kind) => {
      const result = await run({ type: "create", relativePath, kind });
      if (result === null) return false;
      callbacks.onCreated?.(result.relativePath, kind);
      return true;
    },
    move: async (fromPath, toPath) => {
      if (fromPath === toPath) return true;
      const result = await run({ type: "move", fromPath, toPath });
      if (result === null) return false;
      callbacks.onMoved?.(fromPath, result.relativePath);
      return true;
    },
    duplicate: async (relativePath, isDirectory, exists) => {
      const toPath = duplicateName(relativePath, isDirectory, exists);
      const result = await run({ type: "copy", fromPath: relativePath, toPath });
      return result !== null;
    },
    trash: async (relativePath) => {
      const result = await run({ type: "trash", relativePath });
      if (result === null) return false;
      callbacks.onRemoved?.(relativePath);
      const trashId = result.trashId;
      const toastId = toastManager.add({
        type: "success",
        title: m(msg`Moved ${{ name: baseNameOf(relativePath) }} to trash`),
        ...(trashId === undefined
          ? {}
          : {
              actionProps: {
                children: m(msg("Undo")),
                onClick: () => {
                  toastManager.close(toastId);
                  void restore(trashId, relativePath);
                },
              },
            }),
      });
      return true;
    },
  };
}
