import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { registerCommands } from "../../shortcuts/dispatcher";

/** The `files.open` keybinding; the sidebar and the command palette open the same page. */
export function FilesShortcut({ paletteOpen }: { readonly paletteOpen: boolean }) {
  const navigate = useNavigate();
  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- registers the files.open command with the shortcut dispatcher and removes it on change or unmount
  useEffect(
    () =>
      registerCommands(
        {
          "files.open": (event) => {
            event.preventDefault();
            event.stopPropagation();
            void navigate({ to: "/files" });
          },
        },
        { when: () => !paletteOpen },
      ),
    [navigate, paletteOpen],
  );
  return null;
}
