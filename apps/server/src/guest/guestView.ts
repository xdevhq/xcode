import {
  type GuestShareView,
  type GuestThreadModel,
  modelProviderLabel,
  type OrchestrationV2AppThread,
  type ServerHarness,
} from "@xcode/contracts";

/** The thread's model as the owner's composer labels it, from the configured harnesses. */
export function guestThreadModel(
  selection: OrchestrationV2AppThread["modelSelection"],
  harnesses: ReadonlyArray<Pick<ServerHarness, "instanceId" | "driver" | "models">>,
): GuestThreadModel {
  const harness = harnesses.find((candidate) => candidate.instanceId === selection.instanceId);
  const model = harness?.models.find((candidate) => candidate.slug === selection.model);
  return {
    driver: harness?.driver ?? null,
    name: model?.name ?? selection.model,
    ...(model?.shortName === undefined ? {} : { shortName: model.shortName }),
    ...(harness && model && modelProviderLabel(harness.driver, model)
      ? { provider: model.provider }
      : {}),
  };
}

/** The share as its guest sees it, or null before the guest has joined. */
export function guestShareView(
  thread: OrchestrationV2AppThread,
  model: GuestThreadModel,
): GuestShareView | null {
  const share = thread.guestShare;
  if (!share || share.guestName === null) return null;
  return {
    shareId: share.id,
    title: thread.title,
    guestName: share.guestName,
    expiresAt: share.expiresAt,
    ...(share.readOnly ? { readOnly: true } : {}),
    messages: share.messages,
    model,
  };
}
