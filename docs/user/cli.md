# CLI reference (`xcode-cli`)

The `xcode-cli` command runs and manages X Code servers, background services, remote access, threads, workflows, and diagnostics. Run `xcode-cli --help` or `xcode-cli <command> --help` for full flags.

See [Install X Code](./install.md#command-line) for installation (`curl -fsSL https://raw.githubusercontent.com/xdevhq/xcode/main/scripts/install.sh | sh` or `irm https://raw.githubusercontent.com/xdevhq/xcode/main/scripts/install.ps1 | iex`).

## Running and connecting

| Command                                | Description                                                                                                                |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `xcode-cli [path]` / `xcode-cli start` | Start a foreground server and open the web app (optionally in a project directory).                                        |
| `xcode-cli serve`                      | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).               |
| `xcode-cli app [path]`                 | Open a directory as a project/thread in the running desktop app.                                                           |
| `xcode-cli up`                         | Interactive setup for remote access (LAN) plus background service (`--lan`, `--no-lan`, `--yes`).                          |
| `xcode-cli relay`                      | Run and manage a [self-hosted relay](./self-hosted-relay.md) (`serve`, `origin`, `export`, `restore`, `move`, `recovery`). |
| `xcode-cli status`                     | Show how other devices can reach this host (`--json`).                                                                     |
| `xcode-cli pair`                       | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                              |

## Background service and updates

| Command                      | Description                                                                                                                                         |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `xcode-cli service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `xcode-cli update [version]` | Update `xcode-cli` and the service (`--allow-downgrade`, `--yes`).                                                                                  |
| `xcode-cli install`          | Install this version as the `xcode-cli` command. To install the background service, run `xcode-cli service install`.                                |
| `xcode-cli uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.xcode/userdata` and `service.env`).                                     |

## Threads, projects, and workflows

| Command              | Description                                                                                                                                                                                                                                                       |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `xcode-cli thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--local`, `--harness`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-xcode-cli-thread). |
| `xcode-cli project`  | Manage projects on the host (e.g. `xcode-cli project add <path> --track <folder>`).                                                                                                                                                                               |
| `xcode-cli workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                                            |

## Environments, auth, themes, and policy

| Command                 | Description                                                                                                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `xcode-cli environment` | Name this environment on every device (`xcode-cli environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `xcode-cli auth`        | Manage pairing codes and sessions (`pairing create`, `session list/revoke/issue`).                                                                                                           |
| `xcode-cli mcp url`     | Print the running server's MCP endpoint (`--json`). See [Outside agents](./outside-agents.md).                                                                                               |
| `xcode-cli theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                          |
| `xcode-cli policy`      | Validate, inspect, sign, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`).                                      |

## Diagnostics and maintenance

| Command                   | Description                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `xcode-cli doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `xcode-cli browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `xcode-cli browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `xcode-cli trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `xcode-cli triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the X Code triage playbook.                |
| `xcode-cli feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
