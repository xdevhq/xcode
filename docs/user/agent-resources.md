# Skills, commands and MCP servers

**Settings → Resources** manages what agents can use on one environment: MCP servers, skills,
and your own commands and snippets. Choose the environment and, optionally, a project checkout
with the scope above the page. Environment-wide entries apply to every project; a project can
override or turn off an entry for itself without changing it elsewhere. When a project has
several checkouts on one environment, choose the checkout first; each keeps its own resources.
To change a single thread, choose **Skills, commands and MCP** from the thread's menu in the
sidebar or the command palette. On mobile, open **Settings → Skills, commands and MCP**, the
project's overview, or **Skills, commands and MCP** in a thread's menu or tools.

Use search and the resource type filter to narrow the catalogs. **All** shows each resource in
its management section; **MCP**, **Skills**, **Commands** and **Snippets** show only that type.

## MCP servers

Add a server with its URL or local command and assign it to the harnesses that should receive it. **All
harnesses** also covers harnesses you add later; a server assigned to no harness reaches no session. If a
server can't connect, the others still work. **Test** connects with the form as it is, before you save,
and lists the server's tools or says why it couldn't connect. An OAuth server must be saved and signed in
first.

You can also ask an agent to add, change, switch off or remove a server, for everything or for one project,
from a thread with full access. It adds new servers for all harnesses and asks for secrets in a private card.

A server on another machine needs an `https://` address if it has headers or a sign-in; without them,
`http://` works too. If a server redirects to another address, connecting fails and says where to. Enter
that address if you trust it: X Code sends a secret header or a sign-in only to the address you entered.

Removing a server takes it out of every thread, closes its connections and deletes its stored secrets and
sign-in.

OpenCode gets these servers only when X Code starts it. One you run yourself and connect by **Server URL**
gets none of them, nor X Code's own tools; add servers to its own config instead.

### Secrets and variables

Type a secret header or environment variable into its masked field. It is sent privately when you test or
save and is never shown again. A stored secret stays as it is until you replace it.

Instead of typing a secret you can pick where to read it from: an **Environment variable** of the machine
X Code runs on, written like `Bearer ${TOKEN}`, or a [secret provider](./secrets.md) such as 1Password.
X Code reads it whenever it connects and never saves the value; the text naming it is shown as written.
`${NAME}` also works in an address, a command, its arguments and its working directory.

### Sign-in

With **Detect when saving**, X Code asks a new server whether it takes a sign-in and sets it up that way.
OAuth servers sign in per project with **Sign in**, and you finish in the browser. To sign in, open X Code
over HTTPS or on the machine it runs on.

When an agent works without a server that is signed out, its thread asks you to sign in, on any device.
**Don't ask again** stops that until you next sign in to the server. X Code renews a sign-in before it
expires. The status shows whether a sign-in is saved, not whether the server is reachable right now.

If you registered a client with a secret and the server signs in at another address, enter that address as
the **Issuer** (and the **Token endpoint**, if it is elsewhere too). X Code sends the secret only to the
server's own address or the ones you enter.

### Projects and threads

A project or thread can override any field of an inherited server, including its name and connection.
Fields you leave alone keep following the server, and **Follow definition** puts a changed one back. A
replaced connection needs its secrets entered again.

A thread's MCP servers belong to its agent session. Until the agent has run, the thread has no session and
shows its project's servers. Once it has one, the thread view shows what the session wants, what its harness
confirmed, which servers couldn't connect and why, and whether it needs a restart. **Use project servers
again** drops the thread's own changes.

Changes you make in Settings reach every thread that uses the project, except where you changed or switched
a server in the thread itself. Claude sees new tools right away and Codex with your next message; other
harnesses may start a new agent session with your next message.

### Local commands

A command runs in the thread's folder unless you give it a working directory. X Code starts it when an
agent first uses one of its tools. The first session runs it once to learn its tools; later sessions of the
same harness in the project see them right away. It stops after ten minutes without a call and starts again
on the next one, so anything it kept in memory is gone. Turn on **Start with every session** for a command
that watches files, opens a port or must keep its state.

If a command can't start, its tools stay listed, the agent is told why, and the next call tries again.

### Servers your agents already have

**Your agents' own servers** lists what Claude, Codex, Grok Build, Kiro, Antigravity and fx load from their
own config files on the environment. It is shown for the whole environment, not for a single project. A
server that failed to start or needs a sign-in comes first, with **Sign in** and a link to the thread that
reported it. Switch off one that Claude or Codex loads to leave it out of every X Code thread there; its
config stays as it is. Other agents' servers can only be changed in their own configs.

**Import…** copies servers from those configs, for the whole environment or for one project. The copy is for
all harnesses, and the agent's config stays as it is. Older servers that only speak SSE work too. X Code
never reads a secret that an agent's config spells out, so you enter it again; one the config takes from a
variable comes along. With **Use only this copy in X Code**, agents here stop loading their own server of
that name, so its tools don't appear twice. Turn that back on under **Your agents' own servers**.

### Servers that couldn't be moved

Servers from older versions of X Code, and ones you write into [`settings.json`](./tools.md), move here on
their own. If one doesn't answer at the time, X Code asks it later whether it takes a sign-in. Any that
can't move are listed under **Couldn't be moved here**, and agents don't get them until they have moved.
Most often a server on another machine gets a secret over `http://`: choose **Change address** and enter its
`https://` address, and it moves with its secrets.

### Tool names, permission rules and apps

Agents see a tool here as `<server>__<tool>` of one server called `xcode_catalog`. Claude's own permission
rules still count: a rule such as `mcp__linear__create_issue` also covers that tool of a Resources server
named Linear, except that an allow rule doesn't when Claude has its own server of that name too. For other
agents, write rules for the new name, for example if you had denied a tool there.

Some servers answer with an app: a card in the thread that you can click and type in. Cards from these
servers show in Claude and Codex threads. A card can use only the server it came from, never your other
servers.

## Skills

Managed skills are instructions X Code delivers to harnesses that support them. **History**
restores an earlier revision as a new one. **Install to harness** copies a revision into a
harness's own skills folder and never overwrites a copy someone edited there. **Installed
copies** lists those folders, so you can remove a copy whose skill was renamed or deleted. In a
thread, turning a skill off or on changes only that thread; **Follow project and environment**
undoes it. Choosing a managed skill after `$` in the composer adds its instructions to your
message, labeled with where they came from. Skills a harness finds on its own are listed with
their harness; you can view them and import one as a managed skill. When a managed skill and a harness skill share a name, both stay listed with their source.

## Commands and snippets

In the composer, type `/` to find them. Choosing a command replaces it with its text, and
`$ARGUMENTS` becomes whatever follows the command on that line; choosing a snippet inserts its
text. The result is ordinary draft text you can edit before sending. If the command changed
while it loaded, or you moved on by typing, moving the cursor, selecting text, switching harness
or pressing Escape, nothing is inserted. A managed command with the same name as a harness command is labeled, so you pick
which one you mean. A thread's setting for a command or snippet that was later removed stays
listed for that thread, so you can reset it before the name is reused.

If something changes elsewhere while you edit a skill, command or snippet, your text stays in
the editor and saving is paused until you reload the current version.
