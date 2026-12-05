import { useGT } from "gt-react";
import { PinIcon } from "lucide-react";

import { PanelTabCloseButton } from "~/components/ui/panel-tab-close-button";
import type { FilesPageTab } from "~/filesPageStore";
import { cn } from "~/lib/utils";

import { baseNameOf, parentPathOf } from "../files/fileEntryActions";

export interface FilesEditorTabsProps {
  readonly tabs: ReadonlyArray<FilesPageTab>;
  readonly previewPath: string | null;
  readonly activePath: string | null;
  /** Files with edits not yet written to disk. */
  readonly savingPaths: ReadonlySet<string>;
  readonly onActivate: (path: string) => void;
  readonly onKeep: (path: string) => void;
  readonly onClose: (path: string) => void;
  readonly onContextMenu: (path: string, position: { x: number; y: number }) => void;
}

/** Same-named tabs show their parent folder, so `host/main.rs` and `relay/main.rs` differ. */
function disambiguation(paths: ReadonlyArray<string>): ReadonlyMap<string, string> {
  const byName = new Map<string, string[]>();
  for (const path of paths) {
    const name = baseNameOf(path);
    byName.set(name, [...(byName.get(name) ?? []), path]);
  }
  const hints = new Map<string, string>();
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    for (const path of group) {
      const parent = parentPathOf(path);
      hints.set(path, parent === "" ? "./" : `${baseNameOf(parent)}/`);
    }
  }
  return hints;
}

export function FilesEditorTabs(props: FilesEditorTabsProps) {
  const gt = useGT();
  const entries = [
    ...props.tabs.map((tab) => ({ ...tab, preview: false })),
    ...(props.previewPath === null
      ? []
      : [{ path: props.previewPath, pinned: false, preview: true }]),
  ];
  const hints = disambiguation(entries.map((entry) => entry.path));
  if (entries.length === 0) return null;
  return (
    <div
      role="tablist"
      aria-label={gt("Open files")}
      className="flex min-w-0 flex-1 items-stretch overflow-x-auto bg-background [scrollbar-width:none]"
    >
      {entries.map((entry) => {
        const active = entry.path === props.activePath;
        const saving = props.savingPaths.has(entry.path);
        const name = baseNameOf(entry.path);
        const hint = hints.get(entry.path);
        return (
          <div
            key={`${entry.preview ? "preview" : "tab"}:${entry.path}`}
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            aria-label={entry.path}
            className={cn(
              "group/tab relative flex min-w-0 max-w-56 shrink-0 cursor-pointer items-center gap-1.5 border-r border-border/60 pr-1.5 pl-3 font-mono text-xs text-muted-foreground select-none hover:bg-accent/40",
              active && "bg-card text-foreground",
            )}
            onClick={() => props.onActivate(entry.path)}
            onDoubleClick={() => {
              if (entry.preview) props.onKeep(entry.path);
            }}
            onAuxClick={(event) => {
              if (event.button !== 1) return;
              event.preventDefault();
              props.onClose(entry.path);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              props.onContextMenu(entry.path, { x: event.clientX, y: event.clientY });
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                props.onActivate(entry.path);
              }
            }}
          >
            {active ? (
              <span aria-hidden className="absolute inset-x-0 top-0 h-0.5 bg-primary" />
            ) : null}
            {entry.pinned ? <PinIcon aria-hidden className="size-3 shrink-0" /> : null}
            <span className={cn("truncate", entry.preview && "italic")}>{name}</span>
            {hint === undefined ? null : (
              <span className="shrink-0 text-2xs text-muted-foreground/80">{hint}</span>
            )}
            <PanelTabCloseButton
              label={gt("Close {name}", { name })}
              {...(saving ? { tooltip: gt("Saving…") } : {})}
              onClick={() => props.onClose(entry.path)}
            >
              {saving ? (
                <span aria-hidden className="size-2 rounded-full bg-foreground/70" />
              ) : null}
            </PanelTabCloseButton>
          </div>
        );
      })}
    </div>
  );
}
