# FAQ

## Is X Code a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. X Code drives those harnesses through one fast interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, Grok Build, OpenCode, Google Antigravity, Kiro, Pi, Muse Code, fx, or any [ACP agent](./harnesses-acp.md). See [Harness setup](./install.md#harnesses).

## Why use X Code instead of Claude Code or the Codex app?

- **Bring your own subscription**: Use Claude, Codex, and every other agent you already have installed in one place.
- **Remote-first**: Run `xcode-cli up` on any box and drive it from anywhere.
- **Native mobile app**: Approve steps, review PRs, and steer threads from iOS and Android.
- **Open source**: Fork the source code under your own branding if you ever want something different.

## Can I use X Code with my Claude Code subscription?

Yes.

## How much does X Code cost?

Nothing. You pay your own model/agent providers. Remote access is free too: pair over your LAN or Tailscale, or run your own relay.

## Why is my Claude 5-hour limit draining so fast?

Since v0.1.7, Claude in X Code drains your 5-hour limit at the same rate as Claude Code directly (an earlier Anthropic Agent SDK discrepancy has been resolved). If you still see it, [update X Code](./updating.md) on the machine running your agents.

## How do I use X Code remotely?

Your agents run wherever the X Code server runs (desktop, server, or VPS). Run `xcode-cli up` on that machine and connect via LAN, Tailscale, or a [self-hosted relay](./self-hosted-relay.md). See [Remote access](./remote-access.md).

## How do I use X Code on my phone?

Build the iOS or Android app from source (there is no store listing) and connect it to your computer with a pairing link. The phone is a remote control—your host computer runs the agents and must stay on. See [Mobile app](./install.md#mobile-app) and [Remote access](./remote-access.md).

## Will I get banned for using my subscription?

No. X Code stays within the TOS of Claude Code, Codex, Google Antigravity, Grok Build, and official ACP bindings.

## Can I add a bunch of accounts for one harness?

X Code intentionally does not include an automatic multi-account switcher to avoid risking harness TOS bans. Adding a separate work/personal account is supported ([Codex](./harnesses-codex.md#use-multiple-accounts), [Claude](./harnesses-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), X Code can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another harness instance in **Settings → Harnesses** with its own environment variables and endpoint (your subscription setup stays untouched). See [OpenRouter for Claude](./harnesses-claude.md#openrouter-and-local-routers) and [Harnesses](./install.md#harnesses).

## My model can't see images. Can it still read a screenshot?

Yes. Turn on **View image tool** in **Settings → Threads → Image viewing** and choose a Codex or OpenCode vision model. New agent sessions get a `xcode_view_image` tool: the agent says what to look for and names an image file in its workspace, and the vision model's description comes back to it. PNG, JPEG, WebP and GIF files up to 10 MiB work. Each call is a request to the vision model's provider.

## My agent has no web search. Can it still look things up online?

Yes. Turn on **Web search tool** in **Settings → Threads → Web search** and choose a Claude or Codex search model. New agent sessions get a tool that hands the query to that model, which searches with its own web search and returns an answer with sources. Claude, Codex, Cursor, Grok and OMP agents have their own web search, so they don't get the tool. Each search is a request to the search model's provider.

## Does X Code support local models?

No. X Code focuses on frontier coding agents.

## Does my code go to X Code servers?

No. Code and prompts go directly from your machine to your chosen model provider. Remote connections go directly to your machine or through a relay you run yourself.

X Code sends no product usage events unless whoever runs the server configures an ingest for them. See [Product usage data](./telemetry.md).

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup in **Settings → Worktrees → Cleanup**, or run **Delete now** in **Settings → Maintenance → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

Yes—on-device speech on iOS, Android, and macOS 26+ desktop, or via a paired environment on web/desktop/mobile. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

Yes, all three (desktop app and CLI). Note: there is no standalone `xcode-cli` binary for Intel Macs (use the desktop app there), and Windows users can also run agents inside WSL. See [Install](./install.md).

## Why is my harness not showing up?

Usually the harness CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Binary path** in **Settings → Harnesses** if needed.
