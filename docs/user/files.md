# Files

The **Files** page is a full-window file browser and editor for any of your projects. Open it from
**Files** at the bottom of the sidebar, **Open Files** in the command palette, or the Files shortcut
(⌘⌥F / Ctrl+Alt+F by default, when the terminal is not focused).

Files is not tied to a thread. Pick the project at the top of the tree; the page reopens on the
project and tabs you last had. The chat of the thread you were viewing before opening Files stays
in a column on the right, so you can talk to the agent about the file in front of you. Hide it from
the header when you want the width.

## Tabs

A single click opens a file in the preview tab (shown in italics), which the next single click
replaces. Double-click the file or the tab, or start editing, to keep it open. Pin a tab from its
right-click menu to keep it on the left. Middle-click closes a tab. Edits save automatically; a dot
on a tab means a save is still in flight.

**Go to file** (⌘P / Ctrl+P) and **Search project contents** (⌘⇧F / Ctrl+Shift+F) open their results
as Files tabs while the page is open.

## What changed

Rows show their Git status (modified, added, untracked), and folders show a dot when something
inside them changed. Files an agent changed carry an **agent** badge, or **editing** while a run is
changing them. Use **All**, **Changed** or **Agent** above the tree to narrow it.

**Changed** at the bottom of the tree groups the changes by the thread that made them, then lists
the ones no agent made. **Diff** opens that thread with the file's change selected. Only threads
working in the project folder itself count; threads in their own worktree change other copies of
the files.

## Managing files

Right-click a file or folder to create, rename (F2), duplicate or move it to the trash
(Delete, or ⌘⌫ / Ctrl+Backspace). Drag rows onto a folder to move them. The tree header also has
**New file**, **New folder** and a toggle that hides Git-ignored files.

Moving to the trash shows **Undo** for a moment. Trashed files are kept by the X Code server for
seven days, so this works the same on a remote server as on your own machine; they are not in your
operating system's trash.

The same tree in a thread's right panel has these actions too. Its header can move the tree to the
left or right of the file and **Reveal in file tree** finds the open file again.
