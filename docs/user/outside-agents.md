# Outside agents

Connect external agents (Claude Code or Codex in your terminal, ChatGPT, or any OAuth-capable MCP client) to your X Code environment over MCP to read projects/threads, launch and message threads, and monitor events.

## Quick setup

Open the command palette (`Cmd/Ctrl+K`) and run **Use X Code in another app (MCP)** (or open **Settings → Sharing & access**), pick your app, and follow the prompts.

- Cloud assistants (like ChatGPT or Claude) need an `https://` address for the environment that is reachable from the internet, such as its public origin on your [self-hosted relay](./self-hosted-relay.md).
- To also reach other machines through the same connection, enable **Settings → Labs → Linked environments** and [link them](./remote-access.md#link-another-environment).
- On a headless host, run `xcode-cli mcp url` to print the running server's MCP endpoint (`--json` for scripts).
- To copy the raw MCP endpoint (`https://<environment-address>/mcp`) of the machine you are on, use **MCP URL** in **Settings → Sharing & access**: it uses the route this device is connected over, such as a `localhost` or `https://` address. For a saved remote environment, open its menu in **Settings → Environments → Copy MCP URL**. OAuth requires `https://` or `localhost` (plain `http://` LAN/Tailscale addresses cannot complete OAuth).

### CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http xcode https://<environment-address>/mcp
  claude mcp login xcode   # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add xcode --url https://<environment-address>/mcp
  codex mcp login xcode    # add --no-browser on headless hosts
  ```
- **ChatGPT / other OAuth MCP clients**: Add a custom remote MCP server pointing to `https://<environment-address>/mcp`, using an address the client can reach from the internet, with **OAuth** authentication (no client ID or secret needed).

## Approve access and permissions

The first time an outside agent connects, approve its sign-in page on the environment (via an already-authorized browser, or a one-time pairing code from **Settings → Sharing & access** / `xcode-cli auth pairing create`).

- **Read only**: Inspect projects, threads, harnesses, and models.
- **Supervised → Full access**: Also launch, message, and stop threads up to the granted permission mode. Managing [workflow runs](./workflows.md) or using approval-skipping agent modes requires **Full access** (or your policy's maximum mode).
- Sign-ins last **30 days**; revoke anytime in **Settings → Sharing & access**.

## Available tools and limits

Tools that act as a running X Code thread (`delegate_task`, `create_threads`, `request_secret`, `html_render`, `preview_*`, `device_*`, `xcode_worktree_handoff`) only work for agents running **inside** X Code.

- Use `xcode_thread_launch` + `xcode_thread_wait` / `xcode_thread_read` to run and follow work.
- If a launch reply is lost, call `xcode_thread_list` from the same session with the original `clientRequestId`, project and environment. Use `allProjects: true` for Scratch. An empty list can mean the launch is still in flight. Retrying `xcode_thread_launch` can start work if the first request never arrived.
- Pass `projectId` or `threadId` explicitly (or `allProjects: true` on `xcode_thread_list`).
- **MCP Events (`io.modelcontextprotocol/events`)**: Bots can poll, stream, or subscribe via HTTPS webhooks (up to 1-hour leases; latest 1,000 milestones buffered in memory) for turn, approval, guest, PR watch, and workflow events. For local webhook testing, set `XCODEAPP_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1` on the server.

## Host scripts (`xcode-cli thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(xcode-cli thread start . "Find why the tests are slow")
xcode-cli thread send "$id" "Now fix it" --wait
xcode-cli thread send "$id" "Start over: review the diff" --fresh
xcode-cli thread show "$id"
xcode-cli thread configure "$id" --harness codex --model gpt-5.5
xcode-cli thread settle "$id"
xcode-cli thread list
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--harness <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- Without `--worktree`, a thread starts where the project's new threads do by default. Pass `--local` to start it in the project folder even when that default is a new worktree.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `xcode-cli thread configure` prints a thread's harness and model. With `--harness` and `--model` (and `--option`), it saves them right away, as the `xcode_thread_configure` tool does. A running turn keeps its model, and the next turn uses the new one. A running turn blocks a harness change.
- To start a fresh harness session in the same thread, pass `--fresh` to `xcode-cli thread send`. The composer's `/clear` does not work here: `xcode-cli thread send` passes it to the harness as ordinary message text.
- `xcode-cli thread list` shows a thread that asked a question as `needs input`. `xcode-cli thread send` answers that question instead of queuing a new turn. With `--fresh` it exits with an error until the question is answered.
- `xcode-cli thread settle` moves a finished thread out of the active list, as Settle does in the app. A new message brings it back, or run `xcode-cli thread unsettle`.
- `xcode-cli thread show --json` gives each message `createdBy` (`user`, `agent`, or `system`), `creationSource`, and `senderThreadId`. `creationSource` records how the message reached the thread (`web`, `mobile`, `mcp`, `harness`, or `server`). For messages sent from the composer, the web and desktop apps use `web` and the mobile app uses `mobile`. `mcp` covers sends from another thread, an outside agent, or an `xcode-cli thread` command. A person's answer to an agent's question can have `creationSource` set to `server`. A `null` `createdBy` or `creationSource` means that detail is unknown. A `null` `senderThreadId` means no thread on this machine is recorded as the sender. A sender on a linked machine is not shown.
