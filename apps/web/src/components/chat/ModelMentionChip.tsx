import { useGT } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import {
  collectComposerModelMentions,
  formatComposerModelMention,
  modelMentionEffortOptions,
  modelMentionSlugCandidates,
} from "@xcode/client-runtime/composer-model-mentions";
import type { EnvironmentId, HarnessDriverKind } from "@xcode/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { brandHarnessInstanceEntries, deriveHarnessInstanceEntries } from "~/harnessInstances";
import { serverEnvironment } from "~/state/server";
import { contextChipAccentWithHueOf } from "~/themePalette";
import { ContextChipPopover } from "../contextChipParts";
import { HarnessInstanceIcon, harnessLogoColor } from "./HarnessInstanceIcon";
import { getDisplayModelName } from "./harnessIconUtils";
import { Button } from "../ui/button";
import { PopoverClose } from "../ui/popover";

interface ModelMentionPresentation {
  /** The known model the mention names, which may leave a closing quote or `’s` of it as text. */
  readonly slug: string;
  readonly label: string;
  readonly harnessLabel: string;
  readonly driverKind: HarnessDriverKind;
  readonly harnessDisplayName: string;
  readonly acpRegistryAgentId: string | undefined;
  readonly acpRegistryIconUrl: string | undefined;
  readonly effort: ReturnType<typeof modelMentionEffortOptions>;
}

function presentationsEqual(left: ModelMentionPresentation, right: ModelMentionPresentation) {
  return (
    left.slug === right.slug &&
    left.label === right.label &&
    left.harnessLabel === right.harnessLabel &&
    left.driverKind === right.driverKind &&
    left.harnessDisplayName === right.harnessDisplayName &&
    left.acpRegistryAgentId === right.acpRegistryAgentId &&
    left.acpRegistryIconUrl === right.acpRegistryIconUrl &&
    left.effort?.id === right.effort?.id &&
    left.effort?.choices.length === right.effort?.choices.length &&
    (left.effort?.choices.every((choice, index) => {
      const other = right.effort?.choices[index];
      return other?.id === choice.id && other.label === choice.label;
    }) ??
      true)
  );
}

// Keyed per mention so provider status pushes don't rerender every message that names a model.
const modelMentionPresentationAtom = Atom.family((key: string) =>
  Atom.make((get): ModelMentionPresentation | null => {
    const [environmentId, instanceId, model] = key.split("\u0000") as [string, string, string];
    if (!environmentId) return null;
    const config = get(serverEnvironment.configValueAtom(environmentId as EnvironmentId));
    const harness = config?.harnesses.find((candidate) => candidate.instanceId === instanceId);
    const slugs = modelMentionSlugCandidates(model);
    const option = slugs
      .map((slug) => harness?.models.find((candidate) => candidate.slug === slug))
      .find((candidate) => candidate !== undefined);
    if (!config || !harness || !option) return null;
    const [entry] = brandHarnessInstanceEntries(
      deriveHarnessInstanceEntries([harness]),
      config.settings,
    );
    if (!entry) return null;
    const next: ModelMentionPresentation = {
      slug: option.slug,
      label: getDisplayModelName(option),
      harnessLabel: option.provider ?? entry.displayName,
      driverKind: entry.driverKind,
      harnessDisplayName: entry.displayName,
      acpRegistryAgentId: entry.acpRegistryAgentId,
      acpRegistryIconUrl: entry.acpRegistryIconUrl,
      effort: modelMentionEffortOptions(option.capabilities?.optionDescriptors),
    };
    const previous = Option.getOrNull(get.self<ModelMentionPresentation | null>());
    return previous && presentationsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("model-mention-presentation")),
);

export function modelMentionKey(instanceId: string, model: string): string {
  return `${instanceId}\u0000${model}`;
}

// Keeps its identity until the environment's models change, so status pushes don't reconcile the composer.
export const modelMentionKeysAtom = Atom.family((environmentId: string) =>
  Atom.make((get): ReadonlySet<string> => {
    const config = environmentId
      ? get(serverEnvironment.configValueAtom(environmentId as EnvironmentId))
      : null;
    const next = new Set(
      config?.harnesses.flatMap((harness) =>
        harness.models.map((option) => modelMentionKey(harness.instanceId, option.slug)),
      ),
    );
    const previous = Option.getOrNull(get.self<ReadonlySet<string>>());
    return previous && previous.size === next.size && [...next].every((key) => previous.has(key))
      ? previous
      : next;
  }).pipe(Atom.withLabel("model-mention-keys")),
);

function logoAccent(driverKind: HarnessDriverKind): string | undefined {
  const color = harnessLogoColor(driverKind);
  return (color && contextChipAccentWithHueOf("model", color)) || undefined;
}

export function ModelMentionChip(props: {
  environmentId: EnvironmentId | null;
  instanceId: string;
  model: string;
  source: string;
  onSourceChange?: ((source: string) => void) | undefined;
}) {
  const gt = useGT();
  const presentation = useAtomValue(
    modelMentionPresentationAtom(
      `${props.environmentId ?? ""}\u0000${modelMentionKey(props.instanceId, props.model)}`,
    ),
  );
  if (!presentation) return props.source;
  const accent = logoAccent(presentation.driverKind);
  const selectedEffort = collectComposerModelMentions(props.source)[0]?.effort;
  const selectedValue =
    selectedEffort?.id === presentation.effort?.id ? selectedEffort?.value : undefined;
  const effortLabel =
    presentation.effort?.choices.find((choice) => choice.id === selectedValue)?.label ??
    selectedEffort?.value;
  const label = effortLabel ? `${presentation.label} · ${effortLabel}` : presentation.label;
  const effort = props.onSourceChange ? presentation.effort : null;
  // An effort suffix follows the slug directly, so such a mention has no closing quote to leave out.
  const tail = selectedEffort ? "" : props.model.slice(presentation.slug.length);
  const source = props.source.slice(0, props.source.length - tail.length);
  const chip = (
    <ContextChipPopover
      kind="neutral"
      accent={accent}
      icon={
        <HarnessInstanceIcon
          driverKind={presentation.driverKind}
          displayName={presentation.harnessDisplayName}
          acpRegistryAgentId={presentation.acpRegistryAgentId}
          acpRegistryIconUrl={presentation.acpRegistryIconUrl}
          className="z-auto"
          iconClassName="size-[1em]"
        />
      }
      label={label}
      accessibleLabel={gt`Model ${{ label }}`}
      copyMarkdown={source}
    >
      <div className="space-y-1 p-2 text-sm">
        <p className="font-medium">{presentation.label}</p>
        <p className="text-muted-foreground">{presentation.harnessLabel}</p>
        {effort ? (
          <fieldset className="mt-2 grid gap-0.5">
            <legend className="mb-1 text-xs text-muted-foreground">{gt`Reasoning effort`}</legend>
            {[{ id: undefined, label: gt`Use default effort` }, ...effort.choices].map((choice) => (
              <PopoverClose
                key={choice.id ?? "inherit"}
                render={
                  <Button
                    size="sm"
                    variant={selectedValue === choice.id ? "secondary" : "ghost"}
                    className="justify-start"
                  />
                }
                aria-pressed={selectedValue === choice.id}
                onClick={() =>
                  props.onSourceChange?.(
                    formatComposerModelMention(
                      props.instanceId,
                      presentation.slug,
                      choice.id === undefined ? undefined : { id: effort.id, value: choice.id },
                    ) + tail,
                  )
                }
              >
                {choice.label}
              </PopoverClose>
            ))}
          </fieldset>
        ) : (
          <p className="font-mono text-xs text-muted-foreground break-all">{source}</p>
        )}
      </div>
    </ContextChipPopover>
  );
  return tail ? (
    <>
      {chip}
      {tail}
    </>
  ) : (
    chip
  );
}
