# Project Work

Work keeps durable tasks, scope, plans, approvals, assignments, evidence, knowledge and decisions
for one project checkout. Approving a scope or plan records your decision; it never starts a
worker.

On web and desktop, choose **Work** at the bottom of the sidebar to see every project, then open a
project or one of its tasks. **Open Work** in the command palette or the configured Work shortcut
(when the terminal is not focused) opens the current project's Work. **Settings → General →
Projects & threads** also opens Work when its scope selects one project checkout.

The page for every project has three views. **Canvases** maps the tasks that are moving or stuck in
each project, with prerequisites on the left. **Live** lists open work with how far each task has
come (scope, build, verify, review); pick one to see why it waits, answer its agent's question and
read what the agent did last. **Monitor** shows the
threads of all working agents side by side, with their latest messages, edits and command output.
Click a card to read that agent's whole thread and message it while the others keep running next to
it; press Esc to go back to all of them.

To keep Work beside a thread, choose **+ → Work** in the thread's right panel and pick a view:
Overview, Board, Roadmap, Tasks, Graph, Trace, Health, Team, Knowledge or Intake. Each view opens as its
own tab for the thread's project, and a task you select opens in a tab of its own. **Full page**
opens the same view on the Work page. On mobile, open the **Work** tab, **Settings → Work**, or
**Open Work** from a project's overview. Work shows the environment and checkout path it acts on, so
two checkouts of the same project stay distinct.

Long lists show one page at a time; use **Next** and **Previous** to reach older entries.

## Board

**Board** is a shared whiteboard for the project: sticky notes, flowchart steps, decisions,
start and end points, tables, text and sections, joined by labeled arrows. Pick a shape from the
tools on the left and click the board to place it, then write in it; double-click an item to edit
it again. Drag items to move them, drag empty space to pan, and use ctrl or a pinch to zoom.

Select an item to change its color or link it to a task. A linked item shows that task's status,
and the panel beside the board lists every task the board links to. The board is saved with the
project's Work, so everyone connected to the environment, and agents with Work access, see the
same board and can change it. On mobile the board is read-only and lists its items by section.

## Roadmap, graph, trace and health

**Roadmap** puts missions on a timeline in Now (active), Next (drafted) and Done lanes, with
paused missions listed below. Missions have no dates of their own: a mission's plan starts when
its first task was created and its build when the first attempt started. **Forecast** extends an
active mission at the pace it has kept so far, and is left out while one of its tasks is blocked
or failed. **Dependencies** draws an arrow when a task in one mission depends on a task in another.

**Graph** shows how missions, tasks, decisions and knowledge connect. Only linked items appear;
prerequisites sit to the left of the work that needs them. Select an item to see its impact
radius, the work a change to it would reach, and what it needs first. The graph is on web and
desktop only.

**Trace** follows each task from scope and approval through acceptance criteria, attempts, proof
and review to done, and counts the gaps across the project. Select a task to see that chain on
its own; **Gaps only** narrows the list to tasks with a gap. The audit log beside it lists every
recorded change, for the whole project or only the selected task.

**Health** runs fixed checks over the project, such as dependency cycles, failed or stalled tasks
and completed tasks without evidence. The score comes from those checks alone, weighted by
severity and by the share of tasks each one affects; each mission gets its own score from the same
checks. **Quick wins** shows how much fixing each check would raise the score. **Fix as task**
creates a task that names the affected tasks; it doesn't change them.

## Tasks and approvals

Create a **Guided** task to record a scope and a plan, each approved separately, or a **Simple**
task with a scope, acceptance criteria and one approval. Each approval names the exact revision
and content it covers. If the scope or plan changes while you are confirming, Work asks you to
review the current revision instead of approving the old one. Changing the scope or plan voids the
earlier approval, and the task shows that it needs approval again. You can revoke a recorded
decision, waive a criterion with a reason, and revoke a waiver.

**Protect** a scope to stop ordinary edits. A protected scope changes only through **Revise
protected scope**, where you review the complete new revision and approve it as a whole.
Protection can't be removed.

Link tasks under **Related tasks** (depends on, blocks, duplicates and so on), and list a plan's
dependencies. Linked tasks open from the task. Record evidence as your own observation, optionally
about one criterion; evidence doesn't mark a criterion met by itself.

Pause, defer, cancel, resume, reopen and reassign are recorded on the task with your reason.
Reassigning names the team member who should take over and pauses the task.

In **Workers**, propose a worker assignment. When the assignment and required scope and plan are
approved, choose **Start worker** and confirm the team member. Approval never starts the worker by
itself. Workers can ask questions, send messages or block on a task; answer questions and resolve
messages from the task or the overview.

A worker works in one repository. In a [project that covers several repositories](multi-repo-projects.md),
choose it under **Repository** when you start the worker. Without a choice, the worker uses the
project folder's repository, or the only repository when the project folder is not one.

The overview starts with **Needs you**, which links to questions, blockers and decisions. **Inbox**
shows messages from workers, and the team roster shows who is working, paused or waiting. Use the
status filters in **Tasks** to focus on work in one state.

If a task changes while you are editing it, your text is kept and Work asks you to review the
current revision before sending.

## Team

On web and desktop, the **Team** tab sets up the project's team: a harness, a model, memory access and
instructions for each of the six roles, and the limits each model runs under. You can edit it, or
disable and enable it again. New teams start with six named agents; override their names, models
and instructions in **Edit team**. Leave a name blank to use the role name. Names are labels and
don't change a role's permissions. Saving only records the configuration; no worker starts. In **Edit team**, generate a face for each
agent, adjust its color and mood, or switch back to initials. Animation plays briefly on preview or
hover and respects reduced-motion settings.

## Review and delivery

**Review and checks** on a task records verification results and review findings against the scope,
plan and code revision they cover. A later change can make an earlier result stale. Add your own
observations under **Evidence**. When work is ready to integrate, **Integration and delivery** lets
you choose reviewed task changes, prepare a pull request, and publish it after approval. Merging is
a separate prepared and approved step.

## Knowledge and decisions

Add knowledge people should keep in mind for the project, and revise it later. A revision
replaces the entry it came from; the earlier version stays as history, marked replaced, and only
the current version can be revised again. Proposed decisions stay proposed until someone accepts
or rejects them; an accepted decision can be superseded by a new proposal.

## All projects

On web and desktop, choose **Work** at the bottom of the sidebar, or **Work** in a project's
breadcrumb, to see **All projects** across connected environments. Open a project to see its Work
overview.

## GitHub issue intake

In **Intake**, choose **Bind repository**. Work asks the server which GitHub repository the
checkout's remote points to and which account is signed in there, and binds only after you
confirm. Then choose **Sync one page** to copy in issues. Nothing syncs in the background. Issue
text is shown as a proposal; refine an issue into a new task, a mission, or an existing task after
reviewing it. Detaching stops syncing and keeps issues already copied; **Bind again** resumes it.
