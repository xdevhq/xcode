# Terminal

X Code includes integrated terminals running on the environment's host machine, with persistent scrollback across reconnects.

## Choose a shell

Set `XCODEAPP_TERMINAL_SHELL` in the X Code server's environment to an executable name or full path (no quotes or arguments) to override the platform default shell for new terminals. This does not affect agent commands or project setup/settle scripts.

Example for Git Bash on Windows (PowerShell, then fully quit and reopen X Code):

```powershell
[Environment]::SetEnvironmentVariable('XCODEAPP_TERMINAL_SHELL', 'C:\Program Files\Git\bin\bash.exe', 'User')
```

> Note: Use `bin\bash.exe`, not `git-bash.exe`. Remove with `$null` to restore the default.

## Links that open a browser

When a command in a terminal on a Linux host opens a web page, such as `gh auth login --web` or a dev server's `--open`:

- **Desktop app on that host**: the page follows **Open links in** (**Settings → Browser**), which picks your default browser (the default) or a new tab in the thread's built-in browser.
- **Other hosts**, such as a server started with `xcode` on a headless or remote machine: the page opens as a new tab in the thread's built-in browser, so you see it on web and mobile.

Pages that aren't `http` or `https`, such as local files, open in the host's default browser. X Code also prints the URL in the terminal, unless the command hides that output, so you can open it yourself if no page appears.

A `BROWSER` you set is kept, even an empty one. You can set it in your shell profile, in the environment that launches X Code, or in a provider instance's environment. If a provider instance removes `BROWSER`, it stays removed. Not available on Windows or macOS, or when the X Code data folder path has spaces or quotes. There, commands open pages as before.

## Scrollback and navigation

Each terminal retains up to **5,000 lines** and **8 MiB** of scrollback on the server.

| Action                     | macOS                              | Windows / Linux                              |
| -------------------------- | ---------------------------------- | -------------------------------------------- |
| Scroll page up/down        | `Shift+PageUp` / `Shift+PageDown`  | `Shift+PageUp` / `Shift+PageDown`            |
| Jump to start / latest     | `Cmd+Shift+Home` / `Cmd+Shift+End` | `Ctrl+Shift+Home` / `Ctrl+Shift+End`         |
| Select all retained output | `Cmd+A`                            | `Ctrl+Shift+A` (`Ctrl+A` stays shell home)   |
| Paste                      | `Cmd+V`                            | `Ctrl+V` on Windows, `Ctrl+Shift+V` on Linux |
| Next / previous terminal   | `Cmd+Shift+]` / `Cmd+Shift+[`      | `Ctrl+Alt+]` / `Ctrl+Alt+[`                  |

On iOS/iPadOS, long-press the terminal to paste or choose **Select Text**.

## Project terminals

Agents can start terminals that belong to the project rather than a thread, such as a dev
server. Open them with **Open project terminals** in the command palette, or from a project's
overview on mobile. Watching one never starts or stops it. Turn on **Allow typing** to send
keystrokes, use **Fit to this window** to resize it for everyone watching, and **Stop** to end
the process. Leaving the page leaves the process running.

## Keep terminals running across server restarts

By default, terminals end when the X Code server stops or restarts. To keep them running, start
the terminal host yourself and point the server at it. The `xcode-host` program ships with the
server; a CLI install keeps it in `~/.xcode/runtime/versions/<version>/xcode-host/`.

```sh
mkdir -m 700 -p ~/.xcode/host
~/.xcode/runtime/versions/<version>/xcode-host/xcode-host \
  serve --listen ws+unix://$HOME/.xcode/host/host.sock
XCODEAPP_HELPER_URL=ws+unix://$HOME/.xcode/host/host.sock xcode-cli serve
```

On Windows, use a named pipe such as `ws+pipe://./pipe/xcode-host`. The socket's folder must belong
to you and must not be writable by other users, or the server refuses to start.

When the server comes back, open terminals reconnect and continue where they left off. If more
output arrived than the host keeps while nothing was connected, the terminal says the output was
truncated. If the host itself stopped, its terminals end with a note saying so. While the host is
not running, the server still starts, Diagnostics shows the terminal host as down, and opening a
terminal names the address it tried. After updating X Code, restart the host from the new version
if the server reports that it speaks a different protocol.

## fish shell

X Code launches `fish` with `no-query-term` to avoid startup delays, which overrides universal `fish_features`. To keep custom flags or re-enable `query-term`, export `fish_features` in the environment that launches X Code.
