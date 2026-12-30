<h1 align="center">Enki</h1>

<p align="center">Enki turns pi into a team lead: you describe a change, approve a spec of what to build and a plan of how, and a team of pi agents explores, codes, tests, clicks through and reviews it in its own git worktree.<br>An extension and a CLI enforce the process, not the model's memory.</p>

<p align="center"><img src="docs/images/dashboard-task.png" alt="Enki's dashboard showing a finished task: its workflow from Start through scout, planner, approval, coder, tester, QA, tests and reviewer to End, with each agent's model and context use"></p>

Enki began as a Claude Code plugin. This is its port to [pi](https://pi.dev): any model pi can use works, and the models and logins are the ones you have set up in pi.

## Install

You need pi, Node 22 or newer and git. In a terminal:

```
pi install git:github.com/Nadir-Alishly/enki
```

Then open pi in your project:

```
/enki-init
```

It sets up `.enki-pi/` and asks what it can't tell from the code. Start a new session afterwards. It runs as the orchestrator: say you want a task, name it and describe the change, and it begins. For anything smaller, just ask. Enki does nothing in projects without `.enki-pi/config.json`. Run `enki doctor` from pi's bash (type `! enki doctor`) to check the setup.

An empty folder works too: run `git init`, then `/enki-init`, and commit `.enki-pi/` on your working branch (`dev` by default) before the first task. That task's plan picks the stack and its test and start commands.

For QA's browser, type `! enki playwright install` at the pi prompt once ([more](docs/servers-and-browser.md#browser-testing)). The `enki` command comes with the extension, so it works inside pi and not in your own terminal.

Enki keeps its own `.enki-pi/` folder, so it runs beside the Claude Code version of Enki without sharing tasks. Each agent runs on the model you are chatting with, unless you pick another on the Agents page or a workflow step names one. To keep a task's code and commands in a container, see the [sandbox](docs/configuration.md#sandbox).

### Updating

```
pi update
```

Then start a new session.

## What happens on a task

Your pi session is the orchestrator. Ask it for something directly and it does it, like any pi session: no rules hold it back. Ask for a **task**, and it passes your request on and runs the team: one pi worker per step, hosted by a small background process (enkid), which you can watch on the [dashboard](docs/dashboard.md). You can also start a task there and steer it to the end, without a terminal. With `ENKI_BACKEND=herdr`, each worker runs in a visible [herdr](https://herdr.dev) pane instead.

With enki's **Full** workflow, the default:

1. **Request.** You name the task and describe the change. The orchestrator writes down your words and passes them on: in a task it carries messages between you and the team, and leaves the planning and design to them.
2. **Scout and spec writer.** The scout explores the code. The spec writer writes the spec from your request and the scout's findings: what is to be built and how it will be judged, with acceptance criteria and the public interface, never how to build it. Questions only you can answer come to you through the orchestrator, and your answers go back.
3. **Spec approval.** The orchestrator shows you the spec, word for word, with `enki_present`. Click yes to approve it, or no to ask for changes, which go back to the spec writer. The approved spec is saved as `spec.md`.
4. **Planner and approval.** The planner writes how to meet the spec: sub-goals, approach and steps, asking you only about the approach. It's shown to you the same way. Approve it, or ask for changes: to the plan, which go back to the planner, or to the spec, which go to the spec writer and then to you again. If the planner finds the spec can't be met, it sends it back to the spec writer instead of planning around it. Nothing changes before you approve both.
5. **Baseline.** `enki verify` records the current test results, so existing failures aren't blamed on the change.
6. **Tests and code, in parallel.** The tester writes tests from the spec, without seeing the code, while the coder implements.
7. **Verify and manual checks, in parallel.** Enki runs the tests itself, with no agent and no tokens, while QA starts the server and uses the software in a browser.
8. **Review.** The reviewer reads the diff once tests pass.
9. **Loops.** Failing tests, QA's bugs and the reviewer's changes go back to the coder, each at most 3 times. Past that, only you decide how to go on. On each visit after a fix, the tester, QA and the reviewer stay in the same session and re-check only what the fix could have changed: the coder names the acceptance criteria it affected, and enki lists the changed files ([more](docs/agents-and-workflows.md#visits-after-a-fix)).
10. **Report.** Each repo's map (or notes) is updated, and you get a report with a scored retrospective on how the task was run.

A plan can pick another workflow, such as **Quick fix** (no scout: a short spec and plan, then the coder, tests and review), **Research** (read-only) or **Map** (builds a repo's [codebase map](docs/memory.md#the-codebase-map)), or one of your own: [agents and workflows](docs/agents-and-workflows.md) are yours to define, share and edit in the dashboard's studio.

<p align="center"><img src="docs/images/studio.png" alt="The workflow studio showing enki's Full workflow as a graph of steps wired by their outcomes"></p>

Agents never commit. Each task works in its own git worktree, and when it finishes, enki commits the work to the task's branch. You review it, push it and merge it yourself.

## Documentation

| Page | What's in it |
|---|---|
| [Parallel tasks](docs/tasks.md) | Branches and worktrees, continuing a PR, ports, env files, databases |
| [Dev servers and browser testing](docs/servers-and-browser.md) | How enki runs your servers, and QA's browser |
| [Dashboard](docs/dashboard.md) | Starting and steering tasks in the browser, moving one to a terminal and back, every page, token usage and cost |
| [Agents and workflows](docs/agents-and-workflows.md) | Making your own agents and workflows, sharing them, worker skills |
| [Memory](docs/memory.md) | The codebase map, and keeping memory in the repo or private |
| [Commands and configuration](docs/configuration.md) | Commands, the `enki` CLI, `.enki-pi/config.json`, the sandbox |
| [Security](docs/security.md) | What enki runs, reads and sends, what it enforces, and what it doesn't |

## Before you rely on it

Without the sandbox, enki is a set of guardrails for a cooperative agent, not a boundary. Its policy refuses what it can see, and a script or an unusual shell form can do what it can't: the [limits](docs/security.md#what-is-not-enforced) are listed in full. It has no telemetry and no remote server, and it never pushes.

## Development

```
npm test
```

To try a working copy, `pi install /path/to/enki-pi` and set `ENKI_DEV_PLUGIN_DIR` to the same path, so workers load it too. Tests run workers as a fake `pi` (`tests/helpers/fake-pi.mjs`) and herdr, docker as fakes too; a few tests start the real pi without a model call.

## License

Apache License 2.0. See [LICENSE](LICENSE).

If you build on enki or redistribute it, keep the [NOTICE](NOTICE) file with your copy and include its attribution in your documentation, as section 4 of the license requires.
