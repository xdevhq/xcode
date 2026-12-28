# Running X Code in the background

Run X Code as a background user service on Linux, macOS, or Windows so your host stays reachable without keeping a terminal open.

## Manage the service

Install `xcode-cli` first ([Command line](./install.md#command-line)), then run these commands on the host machine:

| Task                                    | Command                                                             |
| --------------------------------------- | ------------------------------------------------------------------- |
| Set up access from other devices        | `xcode-cli up`                                                      |
| Check how other devices reach it        | `xcode-cli status`                                                  |
| Install and start (or repair)           | `xcode-cli service install`                                         |
| Check status and log path               | `xcode-cli service status`                                          |
| Update to a newer release               | `xcode-cli update`                                                  |
| Restart                                 | `xcode-cli service restart`                                         |
| Stop and remove from startup            | `xcode-cli service uninstall`                                       |
| Remove service, launcher, and downloads | `xcode-cli uninstall` (keeps `~/.xcode/userdata` and `service.env`) |

- Pairing codes are never written to logs; run `xcode-cli pair` or `xcode-cli up` on the host to connect a device.
- `xcode-cli update` asks before restarting (pass `--yes` in scripts). Pin a version with `xcode-cli update 0.0.42` or downgrade with `--allow-downgrade`.
- The service is named `xcode.service` (systemd) and `com.xcode.xcode.service` (launchd). An existing X Code `xcode.service` is left alone; remove it with X Code's own `xcode-cli service uninstall` if you no longer need it.

## Use the desktop app on the same computer

Only one server can use an X Code home at a time. If the service is already running when you open the desktop app, choose **Turn off and open**. This turns off **Settings → Environments → Local environment** and leaves the service running.

If your projects don't appear, run `xcode-cli pair` and add the link in **Settings → Environments**. To go back to the app's own server, run `xcode-cli service uninstall`, then turn **Local environment** back on.

## Local network access

New services bind to localhost only. Other devices reach them through a [self-hosted relay](./self-hosted-relay.md), or directly: run `xcode-cli up --lan` (sets `XCODEAPP_LAN=true` in `service.env`) to listen on LAN and Tailscale addresses for direct desktop/mobile connections, or `xcode-cli up --no-lan` to disable it. Anyone on that network can reach the port (gated by pairing). `XCODEAPP_HOST` overrides `XCODEAPP_LAN`.

## Configure the service environment

Add `KEY=VALUE` entries to `service.env` in your X Code home directory (`~/.xcode/service.env` by default). Values are literal (quote spaces or `#`; no shell expansion) and survive installs and updates.

```dotenv
XCODEAPP_PORT=3773
XCODEAPP_HOST=127.0.0.1
```

- `PATH`, `XCODEAPP_HOME`, `XCODEAPP_BOOT_SERVICE_UNIT`, and `XCODEAPP_SERVICE_LAUNCHER_CONTEXT` cannot be overridden here.
- Run `xcode-cli service restart` after editing (and `chmod 600 ~/.xcode/service.env` if it holds secrets).

## Platform support

- **Linux**: Requires systemd user services with lingering enabled so X Code starts at boot and survives logout.
- **macOS**: Starts at login, stops at logout. Keep the Mac logged in and awake for unattended access. If agents can't read Desktop/Documents/Downloads, grant Full Disk Access to the `xcode-cli` path in `~/Library/LaunchAgents/com.xcode.xcode.service.plist`. That path stays the same across updates, so the grant carries over; a service installed by an older version moves to it on its next update and needs the grant once more.
- **Windows**: Runs windowless via Task Scheduler (`xcode-<domain>-<user>`) while signed in and auto-restarts on exit. Lock the screen instead of signing out for unattended access.

## Keep the server responsive under memory pressure (Linux)

On Linux, agents run at lower priority than the server, but heavy memory use can still trigger the OOM killer. Run as your normal user:

```sh
xcode-cli service protect
```

It previews system changes, asks for confirmation and `sudo`, and optionally protects Tailscale and SSH too. Run `xcode-cli service restart` for OOM-killer protection to take effect, or `xcode-cli service protect --undo` to remove it.

When the host is in trouble, the sidebar (or a pill at the bottom of the thread
list on mobile) says so: **Low on memory** (this can happen before
memory runs out), **Almost out of disk space** (where X Code keeps its data and
worktrees), **Machine overloaded** (work waiting for a CPU), or **Disk I/O waits**
(some tasks are waiting for disk reads or writes).
A machine that is merely busy shows nothing. With several machines in trouble,
one notice covers them all. On Linux the warning names the agents using the most
memory or CPU, and you can force stop one there to free the machine for the
rest. Their threads also show a warning icon in the thread list.

You can hide the notice until the problem clears, for an hour, or until tomorrow
(on mobile, swipe the pill away to hide it until the problem clears). Hiding
lasts only on that device, and a different problem always shows. A notice hidden
until the problem clears also shows again if the problem comes back later, or if
no device was connected to that machine for a while. The thread warning icons
stay. A machine running an older X Code
Code can't tell when a problem clears, so there only the timed choices are
offered and a swipe hides the pill for an hour.

## Troubleshooting

Run `xcode-cli service status` on the host to see the log path and health checks:

| Status                                 | Fix                                                                                                                                            |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger-disabled`                      | Run `sudo loginctl enable-linger "$(id -un)"` (or `ssh -t your-server '...'`), then retry setup as your normal user. Never run X Code as root. |
| `linger-unavailable`                   | Check `loginctl show-user "$(id -un)" --property=Linger` and verify `systemd-logind`.                                                          |
| `user-manager-unavailable`             | Run `systemctl --user status` in a login session to verify systemd user support.                                                               |
| `service-disabled` / `service-stopped` | Check the log and `systemctl --user status xcode.service`, then run `xcode-cli service install`.                                               |
| `restart-pending`                      | Run `xcode-cli service restart` to switch to the newly installed version.                                                                      |

## Reclaim database space

X Code automatically prunes old internal history while keeping conversations. To keep large databases small, turn on **Settings → Labs → Delete old tool calls** on each machine. Once its database passes 1 GiB, X Code then permanently deletes tool calls, their output and reasoning that nobody has needed for a while:

- **Subagents:** after 2 days without activity. The parent thread keeps the prompt and the answer.
- **Other threads:** after 30 days without activity.
- **Compacted threads:** 2 days after a compaction, long tool input and output from before it goes. The calls stay with the start and end of a long input, and commands keep the last 2,000 characters of their output.

Messages, answers, plans, failed steps, checkpoints, rendered pages, side chats and anything a live fork still shows stay. Turning it off stops the deletion but does not bring anything back. The provider's own session files are separate and are not changed.

With or without it, very long tool input and output is shortened when it is saved.

X Code returns freed space to the disk in the background while you keep working. With 1 GiB or more to return, that takes minutes to a few hours. To get it back at once, use **Reclaim** in **Settings → Maintenance** on any client. X Code on that machine goes offline for a few minutes, and running agents stop. Databases from older versions never shrink on their own until you do this once.

For manually started servers (or CLI use), stop any hand-started server or desktop app and run:

```sh
xcode-cli doctor          # Interactive repair (auto-stops/restarts a background service)
xcode-cli doctor --dry-run
xcode-cli doctor --fix    # Non-interactive recommended repairs
```

- Needs free disk space of ~2× active data size (in `TMPDIR`/`/var/tmp` and beside the database). Large databases can take over an hour.
- `xcode-cli doctor` optionally offers to remove the legacy pre-0.1.0 `state.sqlite` backup only when all active projects and threads exist in the current database (`--fix` never deletes it automatically).
