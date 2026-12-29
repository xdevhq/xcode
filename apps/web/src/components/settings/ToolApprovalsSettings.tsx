import {
  alwaysAllowedCount,
  projectToolApprovals,
  revokeToolApprovalWrites,
  XCODE_TOOLS_TITLE,
} from "@xcode/client-runtime/state/shared-settings";
import { AuthSettingsWriteScope, codexMcpToolApprovalKey } from "@xcode/contracts";
import { T, useGT, useMessages } from "gt-react";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

type Approvals = ReturnType<typeof projectToolApprovals>;

/** X Code's own tools that agents may use without asking, each with a way to take that back. */
export function ToolApprovalsSettings() {
  const gt = useGT();
  const m = useMessages();
  const { targets, groups, connectedEnvironments } = useSettingsScope();
  const writable = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const approvals = projectToolApprovals(
    targets.map(({ environmentId, label, projectId, settings }) => ({
      environment: { environmentId, label },
      projectId,
      settings,
    })),
    groups.map((group) => ({
      label: group.displayName,
      members: group.memberProjects.map((project) => ({ project })),
    })),
  );
  if (approvals.length === 0) return null;
  const revoke = (entries: Approvals) => {
    for (const { environmentId, patch } of revokeToolApprovalWrites(entries))
      void updateSettings({ environmentId, input: { patch } });
  };
  return (
    <FoldedSettingsSection
      id="remembered-tool-approvals"
      title={m(XCODE_TOOLS_TITLE)}
      summary={m(alwaysAllowedCount(approvals.length))}
    >
      {approvals.map((entry) => (
        <SettingsRow
          key={JSON.stringify([entry.environmentId, codexMcpToolApprovalKey(entry.approval)])}
          title={entry.approval.tool}
          description={entry.detail}
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={!writable.has(entry.environmentId)}
              aria-label={`${gt`Revoke approval for ${{ tool: entry.approval.tool }}`} · ${entry.detail}`}
              onClick={() => revoke([entry])}
            >
              <T>Revoke</T>
            </Button>
          }
        />
      ))}
      <div className="flex justify-end px-3 py-2 sm:px-4">
        <Button
          variant="ghost"
          size="sm"
          disabled={!approvals.every(({ environmentId }) => writable.has(environmentId))}
          onClick={() => revoke(approvals)}
        >
          <T>Reset all</T>
        </Button>
      </div>
    </FoldedSettingsSection>
  );
}
