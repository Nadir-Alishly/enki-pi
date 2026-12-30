---
name: enki-init
description: Sets up enki in the current project by filling in .enki-pi/ with its repos, test commands and dev server facts. Runs when the user types /enki-init.
disable-model-invocation: true
---

# Enki init

You're done when `enki validate` and `enki doctor` report no problems, and the user knows what to commit. You never commit.

## 1. Look at the project

`/enki-init` has already created `.enki-pi/` with a config, a playbook and folders (`enki init` does the same from a terminal).

Find its repos, stack, test and lint commands, dev server and local URL. Read only what you need. A repo can be `.` if the project is one repo. Then ask the user, with `enki_question`, only what you can't determine: which folders are repos, the local URL, whether there's a UI to test in a browser, and what must never be touched in tests.

**An empty project** (no code yet) has no commands to find: never fill in the example's. Leave `test` and `lint` as `[]`, and leave out `devServer`, `testGlobs` and `worktree`: the first task's plan picks the stack and names them, and the orchestrator records them in the task's `repo.json`. Ask the user only for the local URL's port, and whether there will be a UI (`"driver": "none"` if not). Then go on from the branch check in step 3: the repo needs a first commit on the working branch before any task can start.

## 2. Fill in `.enki-pi/config.json`

The values here are an example. Use what you found, and leave out what doesn't apply:

```json
{
  "repos": [
    {
      "path": "web",
      "test": ["npm test"],
      "lint": ["npm run lint"],
      "url": "http://localhost:4321",
      "testGlobs": ["tests/**"],
      "devServer": { "start": "npm run dev", "reload": "hot reload", "restartFor": [".env", "config changes"] }
    }
  ],
  "browser": { "driver": "playwright" },
  "policy": { "secrets": [], "protected": [], "bash": [] }
}
```

- **`test` and `lint`:** `enki verify` runs them, and any gate commands, so they must work with no agent present and exit non-zero on failure.
- **`testGlobs`:** where this project's tests really live and how they're named. The tester can write only those files.
- **`devServer.start`:** enki starts the dev server itself, so work out the real command from the project's scripts and docs. It can be anything a shell runs, in any language. If it runs in the background or starts containers (`docker compose up -d`), also set `devServer.stop`. Set `"managedBy": "user"` only if the user wants to run it themselves.
- **`browser`:** QA tests in a headless Playwright browser by default. Use `"driver": "none"` for projects with no UI. Run `enki playwright status`: if it isn't installed, ask the user before running `enki playwright install`, which downloads it.
- **`workflow`:** `full` unless you name another. `enki workflow list` shows enki's templates (`full`, `quick-fix`, `research`) and any the user has in their library. Offer them, and use what the user picks.
- **`mode`:** `"explicit"` keeps normal sessions normal until `/enki-task` is run.
- **Timeouts** have defaults: leave them out unless the user wants a change.
- **Skills and models** aren't set here. Workers start with no skills. If the user wants an agent to have one, or another model, they set it on the dashboard's Agents page, or on a step of the project's workflow in the studio. `enki skills --available` lists the skills installed.

## 3. Prepare for worktrees

Tasks run in their own git worktrees, so check what a fresh checkout lacks, and what differs per task:

- **Gitignored files the app needs,** such as `.env*`: set `worktree.copy`.
- **Dependency folders,** such as `node_modules`: set `worktree.link`, plus `worktree.install` for tasks that change dependencies.
- **The port:** the start command must take one. Use `{port}` in `devServer.start`, such as `npm run dev -- --port {port} --strictPort`. Enki also sets `PORT`. If the app reads other settings that differ per task, map them in `worktree.env`.
- **A database:** add `database` with `copy`, `drop` and `env` commands, using `{task}` for the per-task name.
- **The working branch:** each task branches off `baseBranch`, `dev` by default. Check each repo has it (`git branch --list dev`). If one doesn't, ask the user which branch tasks should start from, and set `baseBranch`.
- **A repo with no commits yet** (`git rev-parse HEAD` fails) can't start a task. At the end, give the user the commands to commit enki's setup on the working branch, such as `git checkout -b dev && git add .enki-pi && git commit -m "enki setup"`.
- **Not in git at all:** set `"worktrees": false`.

## 4. Project rules

Put project-specific rules for the team, such as what tests must never touch, in `.enki-pi/playbook.md`. A heading is `## All`, or a step's id from the workflow, such as `## Tester` or `## Planner`: enki gives each section only to that step.

## 5. Where memory lives

Ask the user, with `enki_question`: **"Do others work in any of these repos without enki?"**

- **No:** run `enki migrate --memory repo`. Each repo gets `.enki-pi/notes.md`, `repo.json` and `playbook.md`, committed with the code, so its memory follows merges exactly. Tell the user to review and commit them on the working branch before the first task: a task reads `repo.json` from its own branch, so one that isn't committed there gives the task no URL or commands.
- **Yes:** run `enki migrate --memory private`. Memory goes in a local git repo per repo, in `.enki-pi/memory/`, hidden from their team's git. Tell them it's local only, that sync can miss a squash mixed with other commits (`enki memory merge <slug>` fixes that), and that reverting code doesn't revert memory.

## 6. Check and finish

1. Run `enki validate`, then `enki doctor`, and fix what they report. What needs the user (a login, a download, a missing branch), tell them.
2. Tell the user enki is ready, what's left for them to commit, and that the next session here starts as orchestrator. Name any command you couldn't confirm, such as a start command you read from a script but never ran.
