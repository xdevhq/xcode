import type { ModelSelection, ProjectId, ServerHarness } from "@xcode/contracts";
import type { UnifiedSettings } from "@xcode/contracts/settings";
import { msg } from "gt-react";

import { resolveEffectiveDefaultModelSelection } from "../../modelSelection";
import {
  resolveDefaultHarnessModelSelection,
  resolveProjectDefaultHarnessModelSelection,
  type HarnessInstanceEntry,
} from "../../harnessInstances";
import { m, type MessageResolver } from "../../i18n/messages";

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
  resolve: MessageResolver = m,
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
    return { selection: saved, harnessNote: harnessNote(savedEntry, resolve) };
  }
  return {
    selection: resolveEffectiveDefaultModelSelection(input.settings, input.harnesses, resolved),
    harnessNote: null,
  };
}

function harnessNote(entry: HarnessInstanceEntry | undefined, resolve: MessageResolver): string {
  if (!entry) return resolve(msg("This harness is not available on this environment."));
  if (!entry.enabled)
    return resolve(msg("{provider} is turned off.", { provider: entry.displayName }));
  return resolve(msg("{provider} is unavailable.", { provider: entry.displayName }));
}
