# Dashboard

Enki has a local web dashboard covering every enki project on this computer. You can start a task there, talk to its orchestrator and approve its spec and plan, without a terminal. Open it from any pi session, in any folder:

```
! enki dashboard --open
```

The `enki` command isn't in your own terminal: see [the enki CLI](configuration.md#the-enki-cli). Any enki session or new task also starts it in the background, so it's usually already running at `http://localhost:4748/`. It keeps its own port and its own folder (`~/.enki-pi/`), so it runs beside the Claude Code version of Enki.

Run from an orchestrator's session, `enki dashboard --open` also opens that task's page, and `enki dashboard link` prints its address. On KDE Plasma, where Wayland won't let a background process hand the browser the focus, enki asks KWin (through a small script over D-Bus) to bring the dashboard's window forward, switching virtual desktops if needed.

## Unlocking a browser

`enki dashboard --open` opens a link that unlocks the browser it opens in, once: the code in it works one time, for a minute, and the browser keeps a key from then on. A browser that isn't unlocked shows **View only**: it can look at every page except the chat, and change nothing. To lock every browser again, stop the dashboard (`enki dashboard stop`) and delete `~/.enki-pi/dashboard-key`.

## Starting a task

**New task** asks what you want done, in your words, and a name, suggested from them, that becomes the branch. The project's usual workflow is selected. **More options** has the repos, an earlier task to continue, and the orchestrator's model and thinking level. You can paste or drop pictures into the request. Starting creates the branch and starts the first agents at once. If something is in the way, such as uncommitted changes, the form says so and nothing is created.

A project shows up in the dashboard as soon as you run `/enki-init` in it.

## The chat

The panel beside a task is its orchestrator: a pi session with no terminal, run by enkid with the same skills, instructions and approvals as in a terminal. Closing the browser doesn't stop it, and it closes by itself when the task finishes. Drag the panel's edge to resize it. Thinking and tool results start folded.

| Input | What it does |
|---|---|
| Enter | Sends. While the orchestrator works, it reads the message at its next step |
| Shift+Enter | New line |
| Alt+Enter | Sends once the orchestrator has finished |
| Alt+Up | Brings waiting messages back to edit |
| Up, Down | Earlier messages |
| Esc | Interrupts the orchestrator. The agents keep working |
| `@` | Finds a file in the project |
| `/` | Skills and commands, with `/model`, `/thinking` and `/compact` |
| `!`, `!!` | Runs a shell command, and shows its output to the orchestrator, or only to you |
| Paste or drop | Adds a PNG, JPEG, GIF or WebP picture, up to 5 MB. It is saved in the task's `pictures/` folder, so agents can see it too |

Commands that switch conversations or set pi up, such as `/new` or `/login`, work only in a terminal.

- **Questions** appear above the input box: click an answer, or type your own.
- **The spec and the plan** open in full on the page when they wait for you, with buttons to approve them or ask for changes. What you approve is the file the step wrote, and only the version the page showed you.

### Between the dashboard and a terminal

A task has one orchestrator at a time, and can move either way. A new conversation takes over from the task's files, and the earlier one stays readable above it.

- **From a terminal:** the panel shows a terminal task's conversation, to read only. Once that pi session is closed, **Continue here** takes the task over, on the model it was using, and its agents carry on. While the session is open, the button isn't there. For a session started before this version, enki can't tell and asks you. A task whose agents run in herdr stays there.
- **To a terminal:** open pi in the project's folder and run `/enki-resume <task>`. It takes the task over, and the dashboard's orchestrator closes, so let it finish its reply first. Agents carry on, and if you had stopped the task, this resumes it.

The new orchestrator knows the request, spec, plan, reports and current step, but not what was only said in the earlier chat: repeat what still matters. Don't open the dashboard's conversation with `pi --session` while it runs, as two pi processes would write to one file.

## Stopping and resuming

- **Stop** ends the orchestrator's reply, every agent and a test run where they are. The files stay as they are, every conversation is kept, and the task's dev server keeps running. Nothing counts as finished or failed by it.
- **Resume** carries on: each agent that was cut off is told to go on where it was, and a test run starts again.
- **A message to a stopped task** wakes only the orchestrator. The agents wait until it has read what you wrote and briefed them again, so use this to correct something.
- **Abandon** ends the task for good, after asking you. What was done so far is committed to the task's branch as unfinished work.
- **After a crash or a reboot** a task shows as **Stopped** and waits for you: Resume and a message work the same way.

Esc in the chat is smaller than Stop: it interrupts only what the orchestrator is doing. In a Docker sandbox, Stop ends enki's wait for a test run, but the tests themselves run out inside the container.

## Follow-ups

A finished task has **Start follow-up**: a new task that works on the same branch, so pushing it updates its pull request.

## When a task needs you

The browser tab shows how many tasks, in all projects, wait for you: a spec or plan to approve, a question, or a decision only you can make. **Notifications**, at the bottom of the sidebar, adds a desktop notification for each. They are off until you turn them on, and come while the dashboard is open in some tab.

## Pages

- **Project view:** a year of finished tasks as a heatmap, usage by agent type over 7, 30 or 90 days, and every task with its status, duration, tokens of each kind, and cost. The chart's bars are dollars, counted on the day they were spent, so a task that runs overnight is split between two days.
- **Task view:** the task's workflow by name, drawn as in the studio and fitted to the page, from Start through both approvals to End. It is the team view too: each agent step shows its state, model, thinking level and how full its context is, and the orchestrator sits top left with its own. A step that came back to the orchestrator wears an orange "With you" badge, and ↩ marks the outcomes that go back to it. Under the title, a line says what is happening now: which steps are working, a spec or plan waiting for your approval, or a step with the orchestrator. Then usage by agent, the plan with each step's status, any alert that needs you, and every entry of the activity feed. Hover or click a step, a usage total or a plan step's owner to pick that agent out everywhere on the page; Escape clears it.
- **Codebase map:** each repo's [map](memory.md#the-codebase-map), on its checked-out branch, as a graph of bubbles: one per map file, a solid line to its parent and a dashed one to each file it links to, across repos too. Each repo has its own color, and a dashed ring marks a repo with no map yet. Drag bubbles around, pan and zoom the canvas; hover a bubble to light its neighbours. Click one, or Tab to it and press Enter, to read the file on the right, with its parent's description, its `Files:`, its size, its areas and links, and links that open the file they name. A yellow ring marks a file over its size limit or missing from its parent's list.
- **Workflows:** every workflow available to the project, with duplicate, export and import. Importing shows each new agent's permissions before anything is saved.
- **Agents:** every agent, enki's own and your library's, with what each may do, its outcomes, what it runs on and which workflows use it. Make a new one from a template, duplicate one of enki's, export and import them. The editor sets the name and type; a table of every tool pi has, with a switch for each: pi's own, the browser and dev server, each MCP server's and each extension's, one by one or all at once; in the same table its limits (what it may change, blind, spec, plan), with a warning for risky combinations; the outcomes, refusing a rename or removal a workflow still wires; the default model, thinking level, timeout and skills; and the instructions, with a preview. Enki's own agents open read-only apart from their model and tools, with a button to duplicate them.
- **Studio:** each workflow opens on one screen. Drag around the canvas and zoom; drag agents in from the library on the left; drag steps to place them; drag from an outcome's port to a step to wire it, or onto empty canvas to create the step there. Lines run square: drag any segment to move it, double-click a segment to add a bend and a bend's handle to take it out, drag a line's end onto another block to send the outcome there, and remove a line with the × on it. The library has two tabs: agents, and built-in steps like Tests, which run without an agent. The inspector on the right sets each step's agent, its model, thinking level and extra skills for this workflow, which steps it waits for, its hand-off limit, and each loop's limit, and offers everything dragging does from the keyboard. Both side panels open and close. A loop without a limit shows red, every change is checked by the same rules the CLI uses, and Save stays off until the workflow can run. Undo and redo with Ctrl+Z and Ctrl+Shift+Z. Enki's own workflows open read-only, with a button to duplicate them. On a phone the studio is for looking only.
- **Project settings:** it edits the project's `.enki-pi/config.json`: the default workflow, activation, worktrees and the working branch, timeouts, the browser, the port range and database copying. Memory mode, repos and their test and dev server commands are shown but not editable. Changes apply to the next agent started. If the file changes elsewhere while you have unsaved edits, the page asks you to reload instead of overwriting it.

## Agent states

The states are Running, Idle, Done and Needs you, plus Stopped, and Error for a worker that vanished from an open task (for instance when enkid was stopped). In a task the dashboard runs, only one that was at work counts: the others come back when they are needed. A running worker also shows the tool it is using. They follow enkid (or herdr) within about 2 seconds. Plan steps come from the approved plan's **Steps** list: each `enki ask --step N` (or `--step 2,3,4`: one visit does all of them) marks its steps active. When the agent finishes they're done, or failed if its outcome went to the orchestrator instead (blocked, an error). If you then decide that step's outcome (`enki outcome <step> <outcome> --by user`), they're done.

## How it works

- One server per computer, owned by no session. It listens only on `127.0.0.1`, refuses requests for any other host name and sends no CORS headers. It changes something only for an unlocked browser, from its own page: the request must come from the dashboard's own origin, as JSON, with that browser's key. That covers the settings, workflow and agent saves, new tasks, and what you send an orchestrator. The project comes from enki's registry, never from the request, and only the fields on the page can change. It exits after 30 minutes with no open task and no open page.
- It reads what enki already writes: the project registry in `~/.enki-pi/projects.json`, each task's state, event log and activity log, and enkid's worker list (or herdr's). Tokens and cost come from pi's own session files, in each task's `sessions/` folder and the orchestrator's session file.

**Usage and cost:** tokens come in four kinds, shown apart because they cost so differently: new input, cache writes, cache reads and output, what the models wrote. Cost is what pi charged for each response, at the model's own rates, so it follows whatever providers and models you use. A provider that bills a plan, such as claude-bridge, records every response at 0, so those responses are priced at the rates pi lists for the same model id (the extension writes them to `~/.enki-pi/prices.json` when you open pi). It is what the work would cost at API prices, not what your plan charged. A model pi has no prices for shows no cost, and its tokens are counted as unpriced. The model list on the settings and agent pages is what `pi --list-models` prints.

A cache in `~/.enki-pi/dashboard.db` saves rereading them, and can be deleted at any time.
- `enki dashboard status` and `enki dashboard stop` check or stop it. After a plugin update, the next start replaces an older server.
- `ENKI_DASHBOARD_PORT` picks another port. `ENKI_DASHBOARD=off` stops enki from starting it.
