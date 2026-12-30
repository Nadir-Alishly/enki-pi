# Security

What enki does on your computer, what it enforces, and where the limits are.

## What enki runs, reads and sends

Enki has no telemetry and no server of its own. Everything below happens on your computer, in projects with `.enki-pi/config.json`.

- **The dashboard window.** `enki dashboard --open` opens the page, and on KDE also loads a one-off KWin script over D-Bus to raise the dashboard's window, and removes it again.
- **The extension.** On every tool call an agent makes, the extension's `tool_call` handler checks the call against the task policy. It appends the tool's name and target to the task's `activity.jsonl`, for the orchestrator's calls too, which it never blocks. At session start it gives the orchestrator its role, records its session on the task and its process in `~/.enki-pi/terminals/` (so the dashboard can tell when it closed), and makes sure enkid is running. Outside enki projects it does nothing.
- **The dashboard's orchestrators.** A task started in the dashboard has a `pi --mode rpc` process as its orchestrator, run by enkid in the project's folder. It is your own pi session without a terminal: unrestricted, like any orchestrator. So an unlocked browser can run anything as you, through the chat or its `!` commands. The dashboard listens only on `127.0.0.1`, and a browser needs a key that `enki dashboard --open` gives it once.
- **Agents.** `enki team start` asks enkid to start one `pi --mode rpc` process per step, with the Enki extension loaded, only the tools its agent has switched on (never the orchestrator's `enki_*` tools), and no skills of its own. An agent nobody changed has pi's built-in tools, `codemode` and every MCP server in your `~/.pi/agent/mcp.json`; one with a browser has no server but its browser. A project's own `.pi/mcp.json` is never loaded. `codemode` lets an agent run a script that calls its other tools, in parallel or with the output filtered; every call a script makes passes the same `tool_call` check as a direct one. Enki never changes your pi settings. enkid is a local process listening on a socket in `~/.enki-pi/`, which only your user can open.
- **Git.** Each task gets a worktree and a branch in your repo. Enki copies the gitignored files listed in `worktree.copy`, such as `.env` files, into the worktree, and commits to the task's branch when the task finishes. It never pushes.
- **Your commands.** `enki verify` runs your configured test commands. Team start runs your dev server, install and database copy commands when the config and plan ask for them.
- **Files outside your projects.** Enki writes to `~/.enki-pi/`: the project registry, the port registry, the dashboard's cache and log, and the Playwright install. The dashboard reads pi's session files, in each task's folder, to count tokens, and runs `pi --list-models` for its model list. Opening an agent also starts pi for a moment, with your extensions and MCP servers, to list their tools.
- **Network.** `enki playwright install` downloads `@playwright/mcp` 0.0.83 from the npm registry, and Chromium only with `--browser`. The dashboard page loads the Geist font from Google Fonts. Enki checks your dev server on localhost. Nothing else leaves your computer through enki.

## What is enforced

These rules hold the task's agents. **Your own session, the orchestrator, has none:** it does what you ask, with the same access as any pi session, including your secrets, processes and git. It is told your project's rules (`policy` in the config) and to be careful, but nothing blocks it. Its instructions, not a hook, keep it to a task's workflow.

| Rule | Enforced by |
|---|---|
| Only read-only steps run before approval, and what the user approves is the spec writer's spec and the planner's plan | `enki` refuses steps out of turn, a workflow with a writing step before Approval is refused, `enki_present` shows the waiting spec or plan from the task's files (the model passes no text), and records approval only when you choose to approve |
| Steps run in the workflow's order | `enki ask` and `enki verify` refuse a step the workflow hasn't made ready |
| Agents can't claim approval | `enki phase approved` is refused, and agents can't edit task state files with file tools |
| Write ownership per agent | `tool_call` handler, on file tools and on visible Bash writes, from each step's agent capabilities |
| Secrets can't be read or written | `tool_call` handler |
| The map holds together, and only its own task's copy changes | The mapper's `map` write level allows only the task's `map/`. `enki memory check` stops a task at its notes step on a broken link or an unlisted file |
| Blind steps can't see the work | On each tool call, the hook compares the tree with a snapshot taken before coding, and blocks those files, `git diff`, recursive search, the plan, and the reports of steps that see the work |
| Work is checked before the end | A workflow where code could reach the end without `verify` or a read-only check is refused. A task can't reach notes or report until its workflow ends. The ways out are the user's: `enki phase done --by user` finishes it as it is, `--abandon` drops it, and both are recorded |
| Test results mean something | `enki verify` refuses while any step that writes is working |
| An agent's outcome is its own | Only the worker reports it, from its agent's list. Only the user can choose one for it (`enki outcome --by user`) |
| No commits, pushes, destructive git, kills, `sudo`, publishing, package installs, server control | `tool_call` handler, including through `bash -c`, `eval`, `xargs`, `find -exec`, substitutions and env wrappers |
| Loops stop at their limit | Past an edge's `max`, the step goes to the orchestrator, and only the user can take it further. A step handed off too often stops the task |
| Each task stays in its own worktree | The hook lets workers write only their task's worktree. The main tree and other tasks' worktrees are refused |
| Secrets stay out of commits | Enki removes everything it copied or linked before it commits |
| Test accounts stay out of files and logs | `enki secret set <name> <value>` stores one outside the repo, readable only by you. Agents read it with `enki secret get <name>`. QA's Playwright browser types it when QA types the secret's name, so QA never sees the value: enki gives Playwright the project's secrets in a file only you can read, `~/.enki-pi/secrets/<project>.browser.env`. Enki replaces its value with `[secret:<name>]` in the events and activity log, and the `tool_call` handler refuses an agent's file write that contains it |
| Workers never wait on a dialog | An RPC worker's dialog requests are cancelled, so it can't hang on one; its questions come back in its reply |
| Workers really run the policy | `enki` waits for each worker's extension to report live, and fails if it doesn't |
| Agents can't drive the dashboard | Changing anything there, and reading a chat, takes a key kept in `~/.enki-pi/`, readable only by you. `tool_call` refuses agents that folder, enkid's socket in it included |
| Agents don't run servers | `tool_call` handler, with `enki` as the only route |

If the policy check itself fails for an agent, the call is refused.

## What is not enforced

Be clear about the limits. Enki is a set of guardrails for a cooperative agent, not a sandbox.

- **The orchestrator is unrestricted.** It could edit a task's state file or its code. Approval still needs your click, in `enki_present` or on the dashboard, but nothing stops a session that goes around it.
- **The dashboard's key is a file of yours.** An agent runs as you, so a script it writes could still read the key, as it could any file. The [sandbox](configuration.md#sandbox) is the hard boundary. An agent can also open the dashboard's view-only pages, which show the plan's steps.
- **MCP and extension tools aren't judged.** Enki decides whether an agent has one, not what it does with it: a server that writes files can write them for an agent that may change nothing, and one that reads files can show a blind agent the work. Switch on only what the agent needs.
- **Bash inspection is pattern matching.** A script file, `python -c`, a build tool or an unusual shell form can do what the patterns can't see. pi has no permission prompts to fall back on. For a hard boundary, use the [sandbox](configuration.md#sandbox).
- **Rules that are only instructions:** the fix-brief style, browser etiquette such as reusing the empty tab, data handling in tests, and "local network only".
- **Blindness has the same limit.** A script, or a path built from variables, can still read the coder's files, and it needs a git repo to know what changed. Tests also see behaviour by running the code, which is the point.
- **Paths built from variables aren't judged.** A write to `$DIR/file`, or after `cd "$DIR"`, passes the path rules, so agents can use scratch folders freely. Deletes through variables are still refused.
- **`.enki-pi/config.json` is trusted.** Enki runs `devServer.start` and `devServer.stop` outside the hooks, and the orchestrator can edit that file, because it records what it learns there. So can you, from the dashboard's settings page, including the database commands. Review changes to it the way you'd review a script.
- **Workers can't be stopped from reading non-secret files** outside their task. Reading is unrestricted apart from secrets.
- **A stored secret can still be seen** in pi's own session files, in what a page shows, and in files a Bash command writes. Enki keeps it out of its own logs and refuses file-tool writes; a value pasted into chat is in that session's file.

Enki is a set of guardrails for a cooperative agent. With `sandbox.mode: "docker"`, a task's workers, tests and dev server also run in a container that can write only the task's worktrees and folder, and reach only allowed hosts.
