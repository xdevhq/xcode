# MCP servers and skills in settings.json

Manage MCP servers in [Resources](./agent-resources.md#mcp-servers), or ask an agent to add one. You can
also write them into `<xcode-home>/userdata/settings.json` (`~/.xcode/userdata/settings.json` by default):
X Code moves them into Resources on its own. Skills are hidden from agents in the same file.

X Code reads the file as soon as it's saved. If it isn't valid JSON or holds a value X Code can't read,
X Code runs on default settings until the file is fixed. The server log says what it couldn't read.

## MCP servers

Servers go under `mcpServers`, keyed by name. A name starts with a lowercase letter and uses only
lowercase letters, digits, `-` and `_`, up to 48 characters. Otherwise the JSON from a server's docs
works as written. Don't put a key or token in this file. Name an environment variable instead, as
`${NAME}`, `${NAME:-default}` or `${env:NAME}`:

```json
{
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
    }
  }
}
```

Once a server has moved, it's gone from the file. Change, switch off or remove it in **Settings →
Resources**, where it's assigned to all harnesses and keeps reading its variables. If Resources already
has a different server of that name, the moved one gets a number, as in `house-2`.

Agents get a server only after it has moved. One that can't move stays in the file, and **Settings →
Resources** lists it under **Couldn't be moved here** with what is in the way. X Code moves it once you
fix that.

If a server only accepts a client you registered with it yourself, as Google's do, give the client's ID
and secret under `oauth`:

```json
{
  "mcpServers": {
    "gmail": {
      "url": "https://gmailmcp.googleapis.com/mcp/v1",
      "oauth": {
        "clientId": "1234-abc.apps.googleusercontent.com",
        "clientSecret": "${GMAIL_CLIENT_SECRET}"
      }
    }
  }
}
```

## Skills

`"disabledSkills": ["grill-me"]` hides those skills from agents on the environment. Use each skill's
exact name. Only Claude, Codex and OpenCode apply it; other agents have no way to hide one skill, so they
can still use it. Agent sessions get the change when they next start.

## Per project

`projectSettingsOverrides`, keyed by project id, changes these for one project:

```json
{
  "projectSettingsOverrides": {
    "<project id>": {
      "mcpServers": {
        "tracker": { "command": "tracker-mcp" }
      },
      "disabledSkills": { "grill-me": false, "prepare-pr": true }
    }
  }
}
```

A server listed here moves into the project's own servers in Resources. Under `disabledSkills`, `true`
hides a skill in the project and `false` brings back one the environment hides.
