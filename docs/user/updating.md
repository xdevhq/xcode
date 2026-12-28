# Updating X Code

X Code clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or harness is behind, the sidebar update button and **Settings → Environments** handle updates.

## Update everything at once

On a machine that is always on (up about 22 hours a day for two of the last three days), the desktop app and the X Code background service download updates for their current track in advance. On other machines, such as laptops and new installs, updates download when you choose to update. Preparing an update leaves the app and server running. Choose when to install it, since restarting can interrupt work. The desktop app also waits for you when Windows or NetworkManager marks the connection as metered.

Click the **Update** button at the bottom of the sidebar (web or desktop) to update outdated harnesses, behind servers, and the desktop app in one step.

- Hover to preview what will update; click while running to view per-machine progress or retry failures.
- Confirmation dialogs show which machines are skipped (offline, manual-only, or already refused by the server's own check) and how many active threads will pause/resume.
- Choose **Later** on the desktop restart countdown to restart when ready.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once X Code starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.
- Updating from V1? Read [Threads from older X Code versions](./thread-migration.md).

## Update a connected server manually

| Situation                           | Action                                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Background service / desktop server | Click **Update server** in **Settings → Environments** (desktop hosts relaunch automatically).                      |
| Installed `xcode-cli`               | Run `xcode-cli update <version>` on the host (then `xcode-cli service restart` if you declined the restart prompt). |
| Package manager (Nix, AUR)          | Update via your package manager.                                                                                    |

Each server checks npm/Homebrew/pnpm using its own local registry and proxy settings.

## Update harnesses

Open **Settings → Harnesses** and click **Update now** on individual harnesses or **Update all** across connected environments. Running chats keep using their current CLI until they end; new sessions and model catalogs refresh automatically. (Harness update checks in **Settings → Maintenance** must be enabled to fetch model catalog updates.)

Turn on **Automatically update harness CLIs** (**Automatic updates** on mobile) in **Settings → Harnesses → Advanced** to install compatible updates per environment when no agent is working or waiting for your approval. A new release is installed once it has been out for a day, and a failed update is retried once a day later (requires harness update checks).

## Mobile updates

- Update connected environments and harnesses from **Settings → Environments** on mobile. A harness's own page in **Settings → Harnesses** can also install a recommended version and copy the update command, and **Update all** at the top of **Harnesses** updates every harness that is behind on the environments you have selected. It leaves out environments you can only view and installations X Code can't update itself, and it is hidden while a project is selected.
- Update the mobile app by installing a newer build. Builds configured with an update URL also apply over-the-air updates on the next app switch, preserving drafts and queued messages.

## Troubleshooting

- **Version mismatch**: Update whichever side (app or server) the connection notice names.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client) and that only one server owns the X Code home directory.
- **Update refused: run the command from the refusal on the server machine**: A background service last started by an older version may roll an update back when its database upgrade takes long. After an earlier timeout, or with a large database, the server refuses the update from the app and keeps running. Update on the host once instead, in a terminal outside X Code, since stopping the service closes X Code's terminals. It has no time limit but makes no backup, and the server is down until the upgrade ends. On Linux:
  1. Stop the service: `systemctl --user stop xcode`.
  2. Copy the database file that the message names, with any `-wal` and `-shm` files beside it. For the default X Code home: `mkdir -m 700 ~/xcode-backup && cp ~/.xcode/userdata/statev2.sqlite* ~/xcode-backup/`. Versions before 0.1.0 use `state.sqlite` instead of `statev2.sqlite`.
  3. Run the command from the message (`xcode-cli update --yes --base-dir <X Code home>`). It returns right away and the service finishes the upgrade; follow "Upgrading database (N of M)" in `userdata/logs/boot-service.log` in that X Code home. If the upgrade is interrupted, finished steps are kept and only the interrupted one starts over. Later updates can run from the app again, however long the database upgrade takes.
- **macOS app did not reopen after an update**: Older versions renamed the app when its label changed. Open X Code from `/Applications` and re-pin it to the Dock.
- **Desktop won't start?** If the recovery window reports an incompatible migration history, use the build that last wrote to the database or install a compatible update. Select **Update** if available or **Copy details** for a bug report.
