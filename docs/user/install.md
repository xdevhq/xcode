# Install X Code

X Code runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install X Code on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (harness) before starting a thread. You can launch X Code first and set up harnesses from the [Welcome page](./welcome-page.md) or **Settings → Harnesses**.

## Command line

Install the `xcode-cli` command to `~/.local/bin` (X Code keeps its data in `~/.xcode`):

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/xdevhq/xcode/main/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/xdevhq/xcode/main/scripts/install.ps1 | iex
```

Set `XCODEAPP_VERSION=<ver>` to pin a version. On macOS and Linux, if the desktop app already set up a newer `xcode-cli`, the script keeps it unless you set a version.

| Task                          | Command                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------ |
| Start server and open web app | `xcode-cli` (or `xcode-cli ./my-project`)                                      |
| Start server without browser  | `xcode-cli serve`                                                              |
| Set up remote access          | `xcode-cli up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `xcode-cli service install` ([Background service](./background-service.md))    |
| Update                        | `xcode-cli update`                                                             |
| Reclaim database space        | `xcode-cli doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `xcode-cli uninstall`                                                          |

If `xcode-cli` reports a server is already running, connect with `xcode-cli pair` or pass a separate `--base-dir`. Run `xcode-cli --help` for all commands.

### Intel Macs

There is no standalone `xcode-cli` binary for Intel Macs—use the desktop app, or build a server from source with `vp` ([development runbook](../operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/xdevhq/xcode
cd xcode && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Download the installer for your platform from [GitHub Releases](https://github.com/xdevhq/xcode/releases). On Debian / Ubuntu, install the `.deb` with `sudo apt install ./X-Code-*.deb`.

- **Linux AppImage**: Make the file executable and run it directly (`chmod +x ./X-Code-*.AppImage && ./X-Code-*.AppImage`; x86_64 and ARM64). Extracted copies cannot update themselves. If you already extracted the app, point your shortcut to the original AppImage. On Ubuntu or Debian, you can also install the `.deb`, which asks for your password when it installs an update.

### The `xcode-cli` command

The desktop app bundles `xcode-cli` and sets it up on first launch (manage anytime under **Settings → About → xcode-cli command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `xcode-cli app` (or `xcode-cli app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install harness CLIs inside that distro). X Code manages its own server runtime inside WSL automatically. With **WSL only** on, the `xcode-cli` command installs inside that distro, where it uses the same server and data as the app.

## Mobile app

There is no store listing; build the app from source (see the [mobile README](https://github.com/xdevhq/xcode/blob/main/apps/mobile/README.md)). The mobile app connects to a server on another machine via [remote access](./remote-access.md).

- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Harnesses

Open **Settings → Harnesses**, select the environment, and enable the harnesses you use. Installation and sign-in always happen on the **environment's machine**. The mobile app lists each account once for all your environments: tap one, then an environment, to turn it on, sign in, or change its settings and environment variables. **Add harness** adds another account or harness to the environments you choose. If Codex, Claude or Antigravity is missing on an environment, you can install it there as you sign in. The same page updates a harness that is behind, or shows the command to run when X Code can't update that installation.

| Harness          | Install and authenticate                                                                                                                | Guide                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**        | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./harnesses-codex.md)             |
| **Claude**       | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./harnesses-claude.md)           |
| **Grok Build**   | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./harnesses-grok.md)         |
| **Antigravity**  | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./harnesses-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./harnesses-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./harnesses-kiro.md)               |
| **OMP**          | Install the supported OMP package and Bun runtime on the server, then authenticate.                                                     | [OMP](./harnesses-omp.md#set-up-omp)      |
| **Pi**           | Install [Pi](./harnesses-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./harnesses-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./harnesses-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./harnesses-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Harnesses → Add harness → Show more**.                                              | [ACP](./harnesses-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the harness's settings.
- **Updates**: Click **Update now** on outdated harness cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra harness instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Harness check timeouts

If a working CLI times out during X Code's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
XCODEAPP_CODEX_PROBE_TIMEOUT_MS=60000 XCODEAPP_CLAUDE_PROBE_TIMEOUT_MS=60000 xcode-cli serve
```

| Harness      | Environment variable                     |
| ------------ | ---------------------------------------- |
| Codex        | `XCODEAPP_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `XCODEAPP_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `XCODEAPP_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `XCODEAPP_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `XCODEAPP_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `XCODEAPP_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `XCODEAPP_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `XCODEAPP_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `XCODEAPP_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `XCODEAPP_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how X Code works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating X Code](./updating.md): keep apps, servers, and harnesses up to date.
