import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  HARNESS_DISPLAY_NAMES,
  type HarnessDriverKind,
  type HarnessInstanceId,
} from "@xcode/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { brandHarnessInstanceEntries, deriveHarnessInstanceEntries } from "~/harnessInstances";
import { serverEnvironment } from "~/state/server";
import { HarnessInstanceIcon } from "./HarnessInstanceIcon";

interface HarnessStartingPresentation {
  readonly displayName: string;
  readonly acpRegistryAgentId: string | undefined;
  readonly acpRegistryIconUrl: string | undefined;
}

// Keyed per instance so provider status pushes don't rerender the live row.
const harnessStartingPresentationAtom = Atom.family((key: string) =>
  Atom.make((get): HarnessStartingPresentation | null => {
    const [environmentId, instanceId] = key.split("\u0000") as [string, string];
    const config = get(serverEnvironment.configValueAtom(environmentId as EnvironmentId));
    const harness = config?.harnesses.find((candidate) => candidate.instanceId === instanceId);
    if (!config || !harness) return null;
    const [entry] = brandHarnessInstanceEntries(
      deriveHarnessInstanceEntries([harness]),
      config.settings,
    );
    if (!entry) return null;
    const next = {
      displayName: entry.displayName,
      acpRegistryAgentId: entry.acpRegistryAgentId,
      acpRegistryIconUrl: entry.acpRegistryIconUrl,
    };
    const previous = Option.getOrNull(get.self<HarnessStartingPresentation | null>());
    return previous &&
      previous.displayName === next.displayName &&
      previous.acpRegistryAgentId === next.acpRegistryAgentId &&
      previous.acpRegistryIconUrl === next.acpRegistryIconUrl
      ? previous
      : next;
  }).pipe(Atom.withLabel("harness-starting-presentation")),
);

/** The logo of the provider a run is waiting on, shown in place of the thinking icon. */
export function HarnessStartingIcon(props: {
  readonly environmentId: EnvironmentId | null;
  readonly instanceId: HarnessInstanceId;
  readonly driver: HarnessDriverKind;
}) {
  const presentation = useAtomValue(
    harnessStartingPresentationAtom(`${props.environmentId ?? ""}\u0000${props.instanceId}`),
  );
  return (
    <HarnessInstanceIcon
      driverKind={props.driver}
      displayName={presentation?.displayName ?? HARNESS_DISPLAY_NAMES[props.driver] ?? ""}
      acpRegistryAgentId={presentation?.acpRegistryAgentId}
      acpRegistryIconUrl={presentation?.acpRegistryIconUrl}
      className="z-auto"
      iconClassName="size-4"
    />
  );
}
