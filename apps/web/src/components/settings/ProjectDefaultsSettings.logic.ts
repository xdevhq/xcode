import type { ModelSelection, ProjectId, ServerHarness } from "@xcode/contracts";
import type { UnifiedSettings } from "@xcode/contracts/settings";
import { mSource } from "gt-react";
import { resolveEffectiveDefaultModelSelection } from "../../modelSelection";
import {
  resolveDefaultHarnessModelSelection,
  resolveProjectDefaultHarnessModelSelection,
  type HarnessInstanceEntry,
} from "../../harnessInstances";
import type { MessageResolver } from "../../i18n/messages";
import { modelProviderNote } from "@xcode/client-runtime/settings-models";

export interface DefaultModelSettingsPresentation {
  readonly selection: ModelSelection | null;
  /** Set when the saved model's provider cannot run; effort stays hidden until it can. */
  readonly harnessNote: string | null;
}

export function resolveDefaultModelSettingsPresentation(
  input: {
    readonly entries: ReadonlyArray<HarnessInstanceEntry>;
    readonly harnesses: ReadonlyArray<ServerHarness>;
    readonly settings: UnifiedSettings;
    readonly projectId: ProjectId | null;
  },
  resolve: MessageResolver = mSource,
): DefaultModelSettingsPresentation {
  const saved = input.settings.defaultModelSelection;
  if (saved === null) {
    const automatic = resolveProjectDefaultHarnessModelSelection(
      input.harnesses,
      input.settings,
      input.projectId,
    );
    return {
      selection: automatic
        ? resolveEffectiveDefaultModelSelection(input.settings, input.harnesses, automatic)
        : null,
      harnessNote: null,
    };
  }

  const savedEntry = input.entries.find((entry) => entry.instanceId === saved.instanceId);
  const resolved = resolveDefaultHarnessModelSelection(input.harnesses, saved);
  // Settings can turn a provider off before the server snapshot catches up, so check both.
  if (
    !savedEntry?.enabled ||
    !savedEntry.isAvailable ||
    resolved?.instanceId !== saved.instanceId
  ) {
    return {
      selection: saved,
      harnessNote: modelProviderNote(savedEntry && { ...savedEntry, isAvailable: false }, resolve),
    };
  }
  return {
    selection: resolveEffectiveDefaultModelSelection(input.settings, input.harnesses, resolved),
    harnessNote: null,
  };
}
