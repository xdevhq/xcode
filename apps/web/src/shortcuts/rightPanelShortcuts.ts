import type { KeybindingCommand } from "@xcode/contracts";

import { isContextMenuOpen } from "../contextMenuFallback";

export function isRightPanelShortcutBlockedByContextMenu(command: KeybindingCommand | null) {
  return (command === "rightPanel.close" || command === "rightPanel.toggle") && isContextMenuOpen();
}
