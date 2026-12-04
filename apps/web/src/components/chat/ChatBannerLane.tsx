import type {
  EnvironmentId,
  OrchestrationV2HarnessFailureClass,
  HarnessInstanceId,
  ServerHarness,
  ThreadId,
} from "@xcode/contracts";
import type { Dispatch, SetStateAction } from "react";
import { dismissHarnessStatusBannerForSession, HarnessStatusBanner } from "./HarnessStatusBanner";
import { dismissThreadErrorBannerForSession, ThreadErrorBanner } from "./ThreadErrorBanner";

/**
 * The banners pinned above the timeline. The dismiss handlers are built here from plain
 * values, so a ChatView render that changes neither banner leaves both cached.
 */
export function ChatBannerLane(props: {
  environmentId: EnvironmentId;
  harnessStatus: ServerHarness | null;
  harnessStatusDismissalKey: string | null;
  onOpenHarnessSetup: (instanceId: HarnessInstanceId) => void;
  threadId: ThreadId;
  threadError: string | null;
  threadErrorClass: OrchestrationV2HarnessFailureClass | null;
  threadErrorCode: string | null;
  threadErrorBannerKey: string | null;
  setThreadError: (threadId: ThreadId | null, error: string | null) => void;
  setThreadErrorBannerDismissTick: Dispatch<SetStateAction<number>>;
}) {
  const {
    harnessStatus,
    harnessStatusDismissalKey,
    onOpenHarnessSetup,
    threadId,
    threadError,
    threadErrorClass,
    threadErrorCode,
    threadErrorBannerKey,
    setThreadError,
    setThreadErrorBannerDismissTick,
  } = props;
  return (
    <div className="chat-banner-lane pointer-events-none absolute top-0 z-30 flex flex-col">
      <HarnessStatusBanner
        environmentId={props.environmentId}
        status={harnessStatus}
        onDismiss={() => dismissHarnessStatusBannerForSession(harnessStatusDismissalKey)}
        onOpenHarnessSetup={onOpenHarnessSetup}
      />
      <ThreadErrorBanner
        error={threadError}
        errorClass={threadErrorClass}
        errorCode={threadErrorCode}
        onDismiss={() => {
          setThreadError(threadId, null);
          dismissThreadErrorBannerForSession(threadErrorBannerKey);
          setThreadErrorBannerDismissTick((tick) => tick + 1);
        }}
      />
    </div>
  );
}
