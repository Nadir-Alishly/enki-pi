# Commands and configuration

Everything you can run and set.

## Commands

| Command | Use |
|---|---|
| `/enki-init` | Set up the current project |
| `/enki-task <request>` | Start a task. In `auto` mode any change request does this |
| `/enki-resume <name>` | Continue a task in a new session, also one [the dashboard runs](dashboard.md#between-the-dashboard-and-a-terminal). Brings its workers back if enkid was stopped |
| `/enki-approve` | Review and approve the spec or plan that waits for you. The orchestrator normally presents it itself with `enki_present`; this is the same, started by you |
| `/enki-status` | Show task state |

Install Enki with `pi install git:github.com/Nadir-Alishly/enki`. It needs pi, Node 22 and git; herdr is optional (`ENKI_BACKEND=herdr` runs each worker in a herdr pane), and Docker only for the [sandbox](#sandbox). Run `enki doctor` to check.

### The enki CLI

The orchestrator drives the `enki` CLI. The extension puts it on the `PATH` of pi's bash tool, in any folder, and not in your own terminal. To run a command yourself, type it at the pi prompt with `!` in front:

```
! enki help
! enki dashboard --open
```

## Configuration

`.enki-pi/config.json`:

| Key | Default | Meaning |
|---|---|---|
| `mode` | `auto` | `auto`: every session here is the orchestrator. `explicit`: only after `/enki-task` |
| `repos[]` | | `path` (required), `name`, `test`, `lint`, `url`, `testGlobs`, `devServer`, `gate` |
| `baseBranch` | `dev` | The branch new tasks fork from |
| `worktrees` | `true` | `false` for a project that isn't in git: tasks share one tree |
| `memory` | `repo` | `repo` or `private`: see [Memory](memory.md) |
| `workflow` | `full` | The workflow new tasks run. See [Agents and workflows](agents-and-workflows.md) |
| `permissionMode` | `auto` | Not used with pi: workers never wait on a prompt |
| `sandbox` | `{ "mode": "off" }` | `"docker"` runs each task's workers, tests and dev server in one container. See [Sandbox](#sandbox) |
| `timeouts` | 15 to 30 minutes, 2 for server start | Milliseconds. For an agent, how long it may show no sign of life; for a command or the server, how long it may take |
| `database` | | `copy`, `drop` and `env` for per-task databases, `default` (`copy`, `shared` or `none`) for plans without a Database line, and `enabled` (`false` stops copying) |
| `policy` | | `secrets` and `protected` globs, and `bash` rules with `pattern` and `reason`. These can only add restrictions, for agents. The orchestrator is told them, and may do otherwise if you ask |

Also in `.enki-pi/`:

- `playbook.md`: project rules, by role, passed to the workers
- `memory/<repo>/`: each repo's memory, in private memory mode
- `tasks/<date>-<slug>/`: plan, reports, `state.json` and `events.jsonl`. Gitignored by default

A plan sets options with lines you approve: `Workflow: <id>` to run another workflow, `Skip: <step>` (or `Tests: none`, `QA: none`) to drop steps, and `Scope: deps`, `Scope: infra` or `Scope: git-init` to unlock extra permissions.

## Workers and prompts

You only talk to the orchestrator. A worker is a pi process with no terminal anyone watches, so it never waits on a prompt: Enki's policy allows or refuses each tool call, and a worker's questions come back in its reply, which the orchestrator asks you with `enki_question`. The spec and the plan reach you through `enki_present`, which shows them and records approval only when you choose to approve.

In a terminal, both dialogs take a click on an option, or the arrow keys and Enter. Clicking needs pi's fullscreen mode, which is the default (`tuiMode`). In a task the dashboard runs, both appear on [its page](dashboard.md#the-chat).

By default workers run under **enkid**, a small background process that Enki starts when you open pi in a project and that outlives the session (it stops after ten minutes with no workers and no dashboard orchestrators). It also runs the orchestrators of tasks the [dashboard](dashboard.md) runs. `enki daemon status` and `enki daemon stop` control it, and stopping it ends them all. If it is lost, `enki resume` starts the task's workers again in their old conversations, and so does **Resume** on the dashboard for a task it runs. A worker's model is its workflow step's, else its agent's, else the one you are chatting with. Set an agent's model on the dashboard's Agents page; for enki's own agents the choice is kept in `~/.enki-pi/models.json`.

## Sandbox

With `"sandbox": { "mode": "docker" }`, each task gets one container, and everything that runs the task's code runs in it: its workers, `enki verify`, the dev server and `worktree.install`. The orchestrator, enkid and git commits stay on the host. It needs Docker, worktrees and the enkid backend.

- **What it can write:** the task's worktrees and its task folder, at the same paths as on the host. A repo's `.git` is read-only, except the worktree's own folder in it. Linked folders such as `node_modules` and the Enki package are read-only. The root filesystem is read-only too, so a write anywhere else fails. Your home folder, `~/.pi` and `~/.ssh` aren't mounted.
- **What it can reach:** the container sits on an internal network whose only way out is a proxy that allows model providers, package registries and the hosts in `sandbox.allow` (for instance `"git.example.com"` or `"*.corp.example"`). Everything else is refused.
- **Credentials:** provider API keys that are set on the host (`ANTHROPIC_API_KEY` and the like, plus any names in `sandbox.env`) are passed in. A command in the container could read them, but the proxy limits where they can be sent. `sandbox.authFile: true` also copies pi's `auth.json`; an OAuth login refreshed in the container is not refreshed on the host, so prefer API keys.
- **MCP servers:** your `mcp.json` stays on the host, so an agent in the container has none of your MCP servers, whatever its tools say.
- **Image:** enki builds `enki-sandbox` (Node, git, ripgrep, the same pi version as the host) once. A project adds its toolchain in `.enki-pi/sandbox.Dockerfile`, starting `FROM enki-sandbox`; it is rebuilt when the file changes.
- **Dev server:** its port is published to `127.0.0.1` for you and the dashboard, and the server is told `HOST=0.0.0.0`. A server that ignores `HOST` and listens only on loopback can't be reached from outside.
- **Lifecycle:** `enki task new` makes the container, `enki resume` starts it again if it stopped, and finishing or abandoning the task removes it, its proxy and its network.
